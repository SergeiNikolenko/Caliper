//! Integration tests for caliper-mcp JSON-RPC server, stdio transport, non-finite float safety,
//! scene-capture error handling, and dev-http trust boundaries.

#![forbid(unsafe_code)]

use std::fs;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::Duration;

use caliper_mcp::{
    CancelHandle, Request, Response, SERVER_NAME, SERVER_VERSION, Server, WORKSPACE_URI,
    marshal_response_bytes, serve_stdio,
};
use serde_json::{Value, json};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("caliper-mcp-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::create_dir_all(&dir);
    dir
}

// Serialize child spawning (and fd-pair creation) so macOS non-atomic pipe()/socketpair()+FD_CLOEXEC
// cannot leak one child's fds into a sibling spawned concurrently on another test thread.
fn with_spawn_lock<T>(f: impl FnOnce() -> T) -> T {
    static SPAWN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SPAWN_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    f()
}

fn spawn_serialized(cmd: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    with_spawn_lock(|| cmd.spawn())
}

#[test]
fn server_privacy_auth_tools_list_and_capture_scene_fix() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = temp_dir("privacy");
    let assets = repo_root().join("plugin/assets");
    let srv = Arc::new(Server::new(&assets, Some(dir.join("recent.json")), None));

    // 1. initialize
    let init = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(1)),
            method: "initialize".to_owned(),
            params: json!({ "protocolVersion": "2025-11-25" }),
        },
        None,
    );
    assert!(init.error.is_none());
    let init_res = init.result.ok_or("missing init result")?;
    assert_eq!(init_res["serverInfo"]["name"], SERVER_NAME);
    assert_eq!(init_res["serverInfo"]["version"], SERVER_VERSION);

    // 2. tools/list contains all 9 tools and Bug #4 fix (knownDocsVersion on viewer_exchange)
    let listed = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(2)),
            method: "tools/list".to_owned(),
            params: Value::Null,
        },
        None,
    );
    let tools = listed.result.ok_or("missing tools/list")?["tools"]
        .as_array()
        .cloned()
        .ok_or("tools not array")?;
    assert_eq!(tools.len(), 9);
    let exchange_tool = tools
        .iter()
        .find(|t| t["name"] == "caliper.viewer_exchange")
        .ok_or("missing viewer_exchange")?;
    assert!(
        exchange_tool["inputSchema"]["properties"]
            .get("knownDocsVersion")
            .is_some(),
        "viewer_exchange schema must advertise knownDocsVersion"
    );

    // 3. open_viewer keeps paths/tokens out of structuredContent and in _meta only
    let stl = repo_root().join("plugin/assets/examples/calibration-cube.stl");
    let opened = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(3)),
            method: "tools/call".to_owned(),
            params: json!({
                "name": "caliper.open_viewer",
                "arguments": { "file": stl.to_string_lossy() }
            }),
        },
        None,
    );
    let open_res = opened.result.ok_or("missing open_viewer result")?;
    let pub_text = open_res["content"][0]["text"]
        .as_str()
        .ok_or("missing text")?;
    assert!(!pub_text.contains("token"));
    assert!(!pub_text.contains("calibration-cube.stl\"}") || !pub_text.contains("/Users/"));
    let sid = open_res["_meta"]["session"]["sessionId"]
        .as_str()
        .ok_or("missing sessionId")?
        .to_owned();
    let tok = open_res["_meta"]["session"]["token"]
        .as_str()
        .ok_or("missing token")?
        .to_owned();
    let pid = open_res["_meta"]["session"]["presentationId"]
        .as_str()
        .ok_or("missing presentationId")?
        .to_owned();

    // 4. Bug #6 fix: failed capture_scene with imageBase64 sets isError: true AND preserves image block
    let srv_bg = Arc::clone(&srv);
    let (sid_c, tok_c, pid_c) = (sid.clone(), tok.clone(), pid.clone());
    let bg = thread::spawn(move || {
        for _ in 0..40 {
            let poll = srv_bg.handle_request(
                &Request {
                    jsonrpc: "2.0".to_owned(),
                    id: Some(json!(10)),
                    method: "tools/call".to_owned(),
                    params: json!({
                        "name": "caliper.viewer_exchange",
                        "arguments": {
                            "sessionId": sid_c,
                            "token": tok_c,
                            "presentationId": pid_c,
                            "knownDocsVersion": 1
                        }
                    }),
                },
                None,
            );
            if let Some(res) = poll.result
                && let Some(aid) = res["_meta"]["payload"]["actions"][0]["actionId"].as_str()
            {
                let _ = srv_bg.handle_request(
                    &Request {
                        jsonrpc: "2.0".to_owned(),
                        id: Some(json!(11)),
                        method: "tools/call".to_owned(),
                        params: json!({
                            "name": "caliper.viewer_exchange",
                            "arguments": {
                                "sessionId": sid_c,
                                "token": tok_c,
                                "presentationId": pid_c,
                                "completed": {
                                    "actionId": aid,
                                    "error": "Could not encode PNG image",
                                    "result": { "imageBase64": "iVBORw0KGgo=" }
                                }
                            }
                        }),
                    },
                    None,
                );
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
    });

    let cap = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(4)),
            method: "tools/call".to_owned(),
            params: json!({
                "name": "caliper.control_viewer",
                "arguments": {
                    "sessionId": sid,
                    "waitMs": 3000,
                    "action": { "type": "capture_scene" }
                }
            }),
        },
        None,
    );
    assert!(bg.join().is_ok());
    let cap_res = cap.result.ok_or("missing capture_scene result")?;
    assert_eq!(cap_res["isError"], json!(true));
    assert_eq!(cap_res["content"][1]["type"], json!("image"));
    assert_eq!(cap_res["content"][1]["data"], json!("iVBORw0KGgo="));

    srv.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn resource_read_survives_deleted_source_assets_and_open_file_inlines()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("resread");
    let fake_assets = dir.join("assets");
    fs::create_dir_all(fake_assets.join("wasm")).map_err(|e| e.to_string())?;
    fs::write(
        fake_assets.join("workspace.html"),
        "<html>caliper-ok</html>",
    )
    .map_err(|e| e.to_string())?;

    let srv = Server::new(&fake_assets, Some(dir.join("recent.json")), None);
    // Delete original assets dir; snapshot + cached HTML must keep serving
    fs::remove_dir_all(&fake_assets).map_err(|e| e.to_string())?;

    let res = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(1)),
            method: "resources/read".to_owned(),
            params: json!({ "uri": WORKSPACE_URI }),
        },
        None,
    );
    assert!(res.error.is_none());
    let html = res.result.ok_or("missing resource")?["contents"][0]["text"]
        .as_str()
        .unwrap_or("")
        .to_owned();
    assert!(html.contains("caliper-ok"));

    // open_file with openai/resource path inlines small STL
    let stl = repo_root().join("plugin/assets/examples/calibration-cube.stl");
    let open_f = srv.handle_request(
        &Request {
            jsonrpc: "2.0".to_owned(),
            id: Some(json!(2)),
            method: "tools/call".to_owned(),
            params: json!({
                "name": "caliper.open_file",
                "arguments": { "file": { "name": "calibration-cube.stl", "resourceUri": "file:///x" } },
                "_meta": { "openai/resource": { "path": stl.to_string_lossy() } }
            }),
        },
        None,
    );
    let of_res = open_f.result.ok_or("missing open_file result")?;
    assert!(of_res["_meta"]["inlineBytes"].is_object());

    srv.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn non_finite_float_serializer_rejects_nan_with_rpc_error() -> Result<(), Box<dyn std::error::Error>>
{
    #[derive(serde::Serialize)]
    struct BadFloat {
        val: f64,
    }
    assert!(caliper_mcp::to_json_vec_checked(&BadFloat { val: f64::NAN }).is_err());
    assert!(caliper_mcp::to_json_vec_checked(&BadFloat { val: f64::INFINITY }).is_err());

    let ok_bytes = marshal_response_bytes(&Response {
        jsonrpc: "2.0",
        id: Some(json!(7)),
        result: Some(json!({ "ok": 1.25 })),
        error: None,
    });
    let parsed: Value = serde_json::from_slice(&ok_bytes).map_err(|e| e.to_string())?;
    assert_eq!(parsed["id"], json!(7));
    assert_eq!(parsed["result"]["ok"], json!(1.25));
    Ok(())
}

struct SharedWriter(Arc<parking_lot::Mutex<Vec<u8>>>);

impl std::io::Write for SharedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn serve_stdio_handles_requests_notifications_and_eof()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("stdio");
    let assets = repo_root().join("plugin/assets");
    let srv = Arc::new(Server::new(&assets, Some(dir.join("recent.json")), None));

    let input = concat!(
        "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
        "not-valid-json\n",
        "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}\n"
    );
    let out_buf: Arc<parking_lot::Mutex<Vec<u8>>> = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let cancel = CancelHandle::new();
    serve_stdio(
        Arc::clone(&srv),
        Cursor::new(input.as_bytes().to_vec()),
        SharedWriter(Arc::clone(&out_buf)),
        cancel,
    )
    .await?;

    let raw = String::from_utf8_lossy(&out_buf.lock()).into_owned();
    let lines: Vec<Value> = raw
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    // Notification omitted -> expect parse error (-32700) + ping response (id: 1)
    assert_eq!(lines.len(), 2);
    assert!(lines.iter().any(|v| v["error"]["code"] == json!(-32700)));
    assert!(
        lines
            .iter()
            .any(|v| v["id"] == json!(1) && v["result"].is_object())
    );

    srv.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[cfg(feature = "dev-http")]
#[test]
fn dev_http_trust_boundary_enforces_host_origin_token_content_type_and_csp() {
    use caliper_mcp::dev_http::{DevHttpConfig, handle_dev_http_bytes, validate_loopback_addr};
    use http::{HeaderMap, HeaderValue, Method, StatusCode, header};

    assert!(validate_loopback_addr("0.0.0.0:4179").is_err());
    assert!(validate_loopback_addr("192.168.1.2:4179").is_err());
    assert!(validate_loopback_addr("127.0.0.1:4179").is_ok());
    assert!(validate_loopback_addr("localhost:4179").is_ok());
    assert!(validate_loopback_addr("[::1]:4179").is_ok());

    let dir = temp_dir("devhttp");
    let assets = repo_root().join("plugin/assets");
    let srv = Arc::new(Server::new(&assets, Some(dir.join("recent.json")), None));
    let cfg = DevHttpConfig {
        expected_host: "127.0.0.1:4179".to_owned(),
        ephemeral_token: "secret-test-token".to_owned(),
    };
    let cancel = CancelHandle::new();

    // 1. Wrong Host -> 403
    let mut bad_host = HeaderMap::new();
    bad_host.insert(header::HOST, HeaderValue::from_static("evil.example"));
    let r1 = handle_dev_http_bytes(&srv, &cfg, &Method::GET, "/", &bad_host, &[], &cancel);
    assert_eq!(r1.status(), StatusCode::FORBIDDEN);

    // 2. Valid Host -> 200 with strict CSP
    let mut ok_host = HeaderMap::new();
    ok_host.insert(header::HOST, HeaderValue::from_static("127.0.0.1:4179"));
    let r2 = handle_dev_http_bytes(&srv, &cfg, &Method::GET, "/", &ok_host, &[], &cancel);
    assert_eq!(r2.status(), StatusCode::OK);
    let csp = r2
        .headers()
        .get(header::CONTENT_SECURITY_POLICY)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(csp.contains("default-src 'none'"));

    let body = br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#;

    // 3. Missing token -> 401
    let mut no_tok = ok_host.clone();
    no_tok.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let r3 = handle_dev_http_bytes(
        &srv,
        &cfg,
        &Method::POST,
        "/api/mcp",
        &no_tok,
        body,
        &cancel,
    );
    assert_eq!(r3.status(), StatusCode::UNAUTHORIZED);

    // 4. Cross-origin Origin -> 403
    let mut bad_origin = no_tok.clone();
    bad_origin.insert(
        header::ORIGIN,
        HeaderValue::from_static("https://evil.example"),
    );
    bad_origin.insert(
        "x-caliper-dev-token",
        HeaderValue::from_static("secret-test-token"),
    );
    let r4 = handle_dev_http_bytes(
        &srv,
        &cfg,
        &Method::POST,
        "/api/mcp",
        &bad_origin,
        body,
        &cancel,
    );
    assert_eq!(r4.status(), StatusCode::FORBIDDEN);

    // 5. Wrong Content-Type -> 415
    let mut bad_ct = ok_host.clone();
    bad_ct.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    bad_ct.insert(
        "x-caliper-dev-token",
        HeaderValue::from_static("secret-test-token"),
    );
    let r5 = handle_dev_http_bytes(
        &srv,
        &cfg,
        &Method::POST,
        "/api/mcp",
        &bad_ct,
        body,
        &cancel,
    );
    assert_eq!(r5.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // 6. Valid same-origin JSON + token -> 200
    let mut ok_post = no_tok;
    ok_post.insert(
        header::ORIGIN,
        HeaderValue::from_static("http://127.0.0.1:4179"),
    );
    ok_post.insert(
        "x-caliper-dev-token",
        HeaderValue::from_static("secret-test-token"),
    );
    let r6 = handle_dev_http_bytes(
        &srv,
        &cfg,
        &Method::POST,
        "/api/mcp",
        &ok_post,
        body,
        &cancel,
    );
    assert_eq!(r6.status(), StatusCode::OK);

    srv.close();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn non_finite_floats_rejected_and_wait_ms_clamped() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("finite_and_wait");
    let assets = repo_root().join("plugin/assets");
    let srv = Server::new(&assets, Some(dir.join("recent.json")), None);

    // 1. Bazis NaN script fails cleanly via caliper.open_viewer (never emits null in bbox)
    let bazis_nan = dir.join("nan.bscript");
    fs::write(&bazis_nan, "AddVertPanel(0, 0, Math.sqrt(-1), 500, 0);\n")?;
    let res_nan = srv
        .handle_request(
            &Request {
                jsonrpc: "2.0".to_owned(),
                id: Some(json!(101)),
                method: "tools/call".to_owned(),
                params: json!({
                    "name": "caliper.open_viewer",
                    "arguments": { "file": bazis_nan.to_string_lossy() }
                }),
            },
            None,
        )
        .result
        .ok_or("missing nan result")?;
    assert_eq!(res_nan.get("isError").and_then(Value::as_bool), Some(true));

    // 2. Extreme PTS coordinates (-1e308 / 1e308) fail cleanly (never emit null in bbox)
    let pts_inf = dir.join("extreme.pts");
    fs::write(&pts_inf, "-1e308 0 0\n1e308 0 0\n")?;
    let res_pts = srv
        .handle_request(
            &Request {
                jsonrpc: "2.0".to_owned(),
                id: Some(json!(102)),
                method: "tools/call".to_owned(),
                params: json!({
                    "name": "caliper.open_viewer",
                    "arguments": { "file": pts_inf.to_string_lossy() }
                }),
            },
            None,
        )
        .result
        .ok_or("missing pts result")?;
    assert_eq!(res_pts.get("isError").and_then(Value::as_bool), Some(true));

    // 3. control_viewer clamps huge waitMs and respects cancellation without panicking
    let open = srv
        .handle_request(
            &Request {
                jsonrpc: "2.0".to_owned(),
                id: Some(json!(103)),
                method: "tools/call".to_owned(),
                params: json!({
                    "name": "caliper.open_viewer",
                    "arguments": { "example": "calibration-cube" }
                }),
            },
            None,
        )
        .result
        .ok_or("missing open result")?;
    let sid = open["structuredContent"]["sessionId"]
        .as_str()
        .ok_or("missing sessionId")?;
    let cancel = std::sync::atomic::AtomicBool::new(true);
    let ctrl = srv
        .handle_request(
            &Request {
                jsonrpc: "2.0".to_owned(),
                id: Some(json!(104)),
                method: "tools/call".to_owned(),
                params: json!({
                    "name": "caliper.control_viewer",
                    "arguments": {
                        "sessionId": sid,
                        "waitMs": i64::MAX,
                        "action": { "type": "reset_camera" }
                    }
                }),
            },
            Some(&cancel),
        )
        .result
        .ok_or("missing control result")?;
    assert_eq!(ctrl.get("isError").and_then(Value::as_bool), Some(true));

    srv.close();
    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn binary_exits_bounded_when_stdout_pipe_stalls() -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write as _;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    let bin = env!("CARGO_BIN_EXE_caliper-mcp");
    let assets = repo_root().join("plugin/assets");
    let run_case = |bin_path: &'static str,
                    assets_dir: PathBuf,
                    label: &'static str,
                    extra_lines: Vec<String>|
     -> Result<(), String> {
        let mut cmd = Command::new(bin_path);
        cmd.arg("--assets-dir")
            .arg(&assets_dir)
            .env("HOME", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child =
            spawn_serialized(&mut cmd).map_err(|e| format!("{label}: spawn failed: {e}"))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("{label}: missing stdin"))?;
        let _unread_stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("{label}: missing stdout"))?;

        let req = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        );
        writeln!(stdin, "{req}").map_err(|e| format!("{label}: write resource failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("{label}: flush resource failed: {e}"))?;

        if !extra_lines.is_empty() {
            thread::sleep(Duration::from_millis(150));
            for line in &extra_lines {
                writeln!(stdin, "{line}")
                    .map_err(|e| format!("{label}: write follow-up failed: {e}"))?;
            }
            stdin
                .flush()
                .map_err(|e| format!("{label}: flush follow-up failed: {e}"))?;
        }
        drop(stdin);

        let start = Instant::now();
        let deadline = start + Duration::from_secs(4);
        let status = loop {
            if let Some(st) = child
                .try_wait()
                .map_err(|e| format!("{label}: try_wait failed: {e}"))?
            {
                break st;
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "{label}: did not exit within 4s on stalled stdout pipe (elapsed {:?})",
                    start.elapsed()
                ));
            }
            thread::sleep(Duration::from_millis(50));
        };
        if !status.success() {
            return Err(format!(
                "{label}: expected clean exit status on bounded shutdown, got {status:?}"
            ));
        }
        if start.elapsed() >= Duration::from_millis(3500) {
            return Err(format!(
                "{label}: expected bounded exit < 3.5s, got {:?}",
                start.elapsed()
            ));
        }
        Ok(())
    };

    let pings_129: Vec<String> = (2..=130)
        .map(|id| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#))
        .collect();
    let pings_300: Vec<String> = (2..=301)
        .map(|id| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#))
        .collect();
    let parse_errs_80: Vec<String> = (0..80).map(|i| format!("{{bad-json-{i}")).collect();
    let mut byte_queue_flood: Vec<String> = (2..=130)
        .map(|id| format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#))
        .collect();
    let pad_12m_spaces = " ".repeat(12 << 20);
    let pad_12m_json = "a".repeat(12 << 20);
    byte_queue_flood.push(format!(
        r#"{{"jsonrpc":"2.0","id":131,"method":"ping"}}{pad_12m_spaces}"#
    ));
    byte_queue_flood.push(format!(
        r#"{{"jsonrpc":"2.0","id":132,"method":"ping"}}{pad_12m_spaces}"#
    ));
    byte_queue_flood.push(format!(
        r#"{{"jsonrpc":"2.0","id":133,"method":"ping","params":{{"p":"{pad_12m_json}"}}}}"#
    ));

    let cases: Vec<(&'static str, Vec<String>)> = vec![
        ("single-resource", Vec::new()),
        ("saturated-output-and-semaphore-129-pings", pings_129),
        ("saturated-queues-300-pings", pings_300),
        ("saturated-inline-80-parse-errors", parse_errs_80),
        ("saturated-byte-queue-3x12mib-pings", byte_queue_flood),
    ];

    let handles: Vec<_> = cases
        .into_iter()
        .map(|(label, lines)| {
            let assets_dir = assets.clone();
            thread::spawn(move || run_case(bin, assets_dir, label, lines))
        })
        .collect();
    for h in handles {
        let res = h.join().map_err(|_| "stalled-stdout worker panicked")?;
        res?;
    }
    Ok(())
}

#[tokio::test]
async fn serve_stdio_bounds_sustained_bidirectional_stall_without_fd_hup()
-> Result<(), Box<dyn std::error::Error>> {
    use std::io::{self, Read, Write};
    use std::sync::{Condvar, Mutex, PoisonError};
    use std::time::Instant;

    struct Gate {
        state: Mutex<(bool, bool)>,
        cv: Condvar,
    }

    struct StalledWriter(Arc<Gate>);
    impl Write for StalledWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let mut st = self.0.state.lock().unwrap_or_else(PoisonError::into_inner);
            st.0 = true;
            self.0.cv.notify_all();
            while !st.1 {
                st = self.0.cv.wait(st).unwrap_or_else(PoisonError::into_inner);
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct BurstThenBlockReader {
        first: Vec<u8>,
        first_pos: usize,
        rest: Vec<u8>,
        rest_pos: usize,
        gate: Arc<Gate>,
    }
    impl Read for BurstThenBlockReader {
        fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
            if self.first_pos < self.first.len() {
                let n = dst.len().min(self.first.len() - self.first_pos);
                dst[..n].copy_from_slice(&self.first[self.first_pos..self.first_pos + n]);
                self.first_pos += n;
                return Ok(n);
            }
            {
                let mut st = self
                    .gate
                    .state
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner);
                while !st.0 {
                    st = self
                        .gate
                        .cv
                        .wait(st)
                        .unwrap_or_else(PoisonError::into_inner);
                }
            }
            if self.rest_pos < self.rest.len() {
                let n = dst.len().min(self.rest.len() - self.rest_pos);
                dst[..n].copy_from_slice(&self.rest[self.rest_pos..self.rest_pos + n]);
                self.rest_pos += n;
                return Ok(n);
            }
            // Never report EOF while test runs; unblock only on teardown.
            let mut st = self
                .gate
                .state
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            while !st.1 {
                st = self
                    .gate
                    .cv
                    .wait(st)
                    .unwrap_or_else(PoisonError::into_inner);
            }
            Ok(0)
        }
    }

    let gate = Arc::new(Gate {
        state: Mutex::new((false, false)),
        cv: Condvar::new(),
    });
    let mut rest = Vec::with_capacity(38 << 20);
    for id in 2..=130 {
        let line = format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#);
        rest.extend_from_slice(line.as_bytes());
        rest.push(b'\n');
    }
    let pad = "a".repeat(12 << 20);
    for id in 131..=133 {
        let line =
            format!(r#"{{"jsonrpc":"2.0","id":{id},"method":"ping","params":{{"p":"{pad}"}}}}"#);
        rest.extend_from_slice(line.as_bytes());
        rest.push(b'\n');
    }

    let reader = BurstThenBlockReader {
        first: br#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#.iter().copied().chain(std::iter::once(b'\n')).collect(),
        first_pos: 0,
        rest,
        rest_pos: 0,
        gate: Arc::clone(&gate),
    };
    let writer = StalledWriter(Arc::clone(&gate));
    let srv = Arc::new(Server::new(repo_root().join("plugin/assets"), None, None));
    let cancel = CancelHandle::new();

    let start = Instant::now();
    let res = tokio::time::timeout(
        Duration::from_secs(4),
        serve_stdio(Arc::clone(&srv), reader, writer, cancel),
    )
    .await;

    {
        let mut st = gate.state.lock().unwrap_or_else(PoisonError::into_inner);
        st.1 = true;
        gate.cv.notify_all();
    }
    srv.close();

    let serve_res = res.map_err(|_| "serve_stdio hung past 4s on bidirectional stall")?;
    serve_res?;
    let elapsed = start.elapsed();
    assert!(
        elapsed >= Duration::from_millis(1900) && elapsed < Duration::from_millis(3500),
        "expected bounded ~2.5s exit on sustained bidirectional stall, got {elapsed:?}"
    );
    Ok(())
}

#[test]
fn binary_delivers_all_responses_to_slow_reader() -> Result<(), Box<dyn std::error::Error>> {
    use std::collections::HashSet;
    use std::io::{Read as _, Write as _};
    use std::os::fd::AsFd as _;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    use rustix::event::{PollFd, PollFlags, Timespec};

    #[derive(Clone, Copy)]
    struct ReaderCadence {
        label: &'static str,
        close_stdin_immediately: bool,
        chunk_bytes: usize,
        pause_ms: u64,
        paced_reads: Option<usize>,
    }

    let bin = env!("CARGO_BIN_EXE_caliper-mcp");
    let assets = repo_root().join("plugin/assets");
    let expected_html = Arc::new(fs::read_to_string(assets.join("workspace.html"))?);

    let run_slow_reader = move |assets_dir: PathBuf,
                                expected_html: Arc<String>,
                                cfg: ReaderCadence|
          -> Result<(), String> {
        let label = cfg.label;
        let mut cmd = Command::new(bin);
        cmd.arg("--assets-dir")
            .arg(&assets_dir)
            .env("HOME", "")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child =
            spawn_serialized(&mut cmd).map_err(|e| format!("{label}: spawn failed: {e}"))?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("{label}: missing stdin"))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("{label}: missing stdout"))?;

        let fail_and_reap = |child: &mut std::process::Child, msg: String| -> String {
            let _ = child.kill();
            let _ = child.wait();
            msg
        };

        let req = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        );
        writeln!(stdin, "{req}").map_err(|e| format!("{label}: write resource failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("{label}: flush resource failed: {e}"))?;

        // Wait deterministically until stdout becomes readable before saturating queues.
        let stdout_fd = stdout.as_fd();
        let mut pfds = [PollFd::new(&stdout_fd, PollFlags::IN)];
        let timeout = Timespec {
            tv_sec: 5,
            tv_nsec: 0,
        };
        let ready = rustix::event::poll(&mut pfds, Some(&timeout))
            .map_err(|e| format!("{label}: poll stdout failed: {e}"))?;
        if ready == 0 {
            return Err(fail_and_reap(
                &mut child,
                format!("{label}: stdout never became readable"),
            ));
        }

        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let close_stdin = cfg.close_stdin_immediately;
        let writer_thread = thread::spawn(move || -> Result<(), String> {
            for id in 2..=130 {
                writeln!(stdin, r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)
                    .map_err(|e| format!("{label}: write ping {id} failed: {e}"))?;
            }
            let pad_spaces = " ".repeat(12 << 20);
            let pad_json = "a".repeat(12 << 20);
            writeln!(
                stdin,
                r#"{{"jsonrpc":"2.0","id":131,"method":"ping"}}{pad_spaces}"#
            )
            .map_err(|e| format!("{label}: write 131 failed: {e}"))?;
            writeln!(
                stdin,
                r#"{{"jsonrpc":"2.0","id":132,"method":"ping"}}{pad_spaces}"#
            )
            .map_err(|e| format!("{label}: write 132 failed: {e}"))?;
            writeln!(
                stdin,
                r#"{{"jsonrpc":"2.0","id":133,"method":"ping","params":{{"p":"{pad_json}"}}}}"#
            )
            .map_err(|e| format!("{label}: write 133 failed: {e}"))?;
            stdin
                .flush()
                .map_err(|e| format!("{label}: flush follow-ups failed: {e}"))?;
            if !close_stdin {
                let _ = release_rx.recv();
            }
            drop(stdin);
            Ok(())
        });

        let mut buf = vec![0u8; cfg.chunk_bytes.max(64 * 1024)];
        let mut acc = Vec::with_capacity(4 << 20);
        let mut seen_ids = HashSet::new();
        let mut resource_text: Option<String> = None;
        let mut line_start = 0usize;
        let mut reads_done = 0usize;
        let loop_deadline = Instant::now() + Duration::from_secs(30);
        let per_read_timeout = Timespec {
            tv_sec: 5,
            tv_nsec: 0,
        };

        loop {
            if Instant::now() >= loop_deadline {
                let _ = release_tx.send(());
                let err = fail_and_reap(
                    &mut child,
                    format!(
                        "{label}: read loop exceeded 30s deadline (seen {}/133 ids, {} bytes)",
                        seen_ids.len(),
                        acc.len()
                    ),
                );
                let _ = writer_thread.join();
                return Err(err);
            }
            {
                let fd = stdout.as_fd();
                let mut rpfds = [PollFd::new(&fd, PollFlags::IN)];
                let ready = rustix::event::poll(&mut rpfds, Some(&per_read_timeout))
                    .map_err(|e| format!("{label}: poll stdout read failed: {e}"))?;
                if ready == 0 {
                    let _ = release_tx.send(());
                    let err = fail_and_reap(
                        &mut child,
                        format!(
                            "{label}: stdout read stalled for 5s (seen {}/133 ids, {} bytes)",
                            seen_ids.len(),
                            acc.len()
                        ),
                    );
                    let _ = writer_thread.join();
                    return Err(err);
                }
            }
            let pacing = cfg.paced_reads.is_none_or(|limit| reads_done < limit);
            let read_len = if pacing { cfg.chunk_bytes } else { buf.len() };
            let n = stdout
                .read(&mut buf[..read_len])
                .map_err(|e| format!("{label}: read stdout failed: {e}"))?;
            if n == 0 {
                break;
            }
            reads_done += 1;
            acc.extend_from_slice(&buf[..n]);
            while let Some(rel_nl) = acc[line_start..].iter().position(|&b| b == b'\n') {
                let line_end = line_start + rel_nl;
                let parsed: Value = serde_json::from_slice(&acc[line_start..line_end])
                    .map_err(|e| format!("{label}: invalid JSON line: {e}"))?;
                let id = parsed["id"]
                    .as_u64()
                    .ok_or_else(|| format!("{label}: response missing numeric id"))?;
                if id == 1 {
                    resource_text = parsed["result"]["contents"][0]["text"]
                        .as_str()
                        .map(str::to_owned);
                }
                seen_ids.insert(id);
                line_start = line_end + 1;
            }
            if seen_ids.len() == 133 && !close_stdin {
                let _ = release_tx.send(());
            }
            if pacing {
                thread::sleep(Duration::from_millis(cfg.pause_ms));
            }
        }

        let _ = release_tx.send(());
        writer_thread
            .join()
            .map_err(|_| format!("{label}: writer thread panicked"))??;

        let wait_start = Instant::now();
        let status = loop {
            if let Some(st) = child
                .try_wait()
                .map_err(|e| format!("{label}: try_wait failed: {e}"))?
            {
                break st;
            }
            if wait_start.elapsed() >= Duration::from_secs(3) {
                return Err(fail_and_reap(
                    &mut child,
                    format!("{label}: child did not exit within 3s after EOF"),
                ));
            }
            thread::sleep(Duration::from_millis(25));
        };

        if !status.success() {
            return Err(format!("{label}: expected exit 0, got {status:?}"));
        }
        if seen_ids.len() != 133 || !(1..=133).all(|id| seen_ids.contains(&id)) {
            return Err(format!(
                "{label}: expected all 133 complete responses, got {} (total bytes read: {})",
                seen_ids.len(),
                acc.len()
            ));
        }
        let Some(actual_html) = resource_text else {
            return Err(format!("{label}: missing resources/read HTML text"));
        };
        if actual_html != *expected_html {
            return Err(format!(
                "{label}: resources/read HTML mismatch ({} vs {} bytes)",
                actual_html.len(),
                expected_html.len()
            ));
        }
        Ok(())
    };

    let cases = [
        ReaderCadence {
            label: "16k-40ms-open-stdin",
            close_stdin_immediately: false,
            chunk_bytes: 16 * 1024,
            pause_ms: 40,
            paced_reads: None,
        },
        ReaderCadence {
            label: "16k-40ms-closed-stdin",
            close_stdin_immediately: true,
            chunk_bytes: 16 * 1024,
            pause_ms: 40,
            paced_reads: None,
        },
        ReaderCadence {
            label: "256b-200ms-open-stdin",
            close_stdin_immediately: false,
            chunk_bytes: 256,
            pause_ms: 200,
            paced_reads: Some(18),
        },
        ReaderCadence {
            label: "256b-200ms-closed-stdin",
            close_stdin_immediately: true,
            chunk_bytes: 256,
            pause_ms: 200,
            paced_reads: Some(18),
        },
        ReaderCadence {
            label: "1k-600ms-open-stdin",
            close_stdin_immediately: false,
            chunk_bytes: 1024,
            pause_ms: 600,
            paced_reads: Some(6),
        },
        ReaderCadence {
            label: "1k-600ms-closed-stdin",
            close_stdin_immediately: true,
            chunk_bytes: 1024,
            pause_ms: 600,
            paced_reads: Some(6),
        },
    ];

    let handles: Vec<_> = cases
        .into_iter()
        .map(|cfg| {
            let assets_dir = assets.clone();
            let html = Arc::clone(&expected_html);
            thread::spawn(move || run_slow_reader(assets_dir, html, cfg))
        })
        .collect();
    for h in handles {
        let res = h.join().map_err(|_| "slow-reader worker panicked")?;
        res?;
    }
    Ok(())
}

#[test]
fn binary_exits_under_one_second_on_sigterm_when_saturated()
-> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write as _;
    use std::os::fd::AsFd as _;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    use rustix::event::{PollFd, PollFlags, Timespec};
    use rustix::process::{Pid, Signal, kill_process};

    let bin = env!("CARGO_BIN_EXE_caliper-mcp");
    let assets = repo_root().join("plugin/assets");

    let mut cmd = Command::new(bin);
    cmd.arg("--assets-dir")
        .arg(&assets)
        .env("HOME", "")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn_serialized(&mut cmd)?;
    let mut stdin = child.stdin.take().ok_or("missing stdin")?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;

    writeln!(
        stdin,
        r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
    )?;
    stdin.flush()?;

    let stdout_fd = stdout.as_fd();
    let mut pfds = [PollFd::new(&stdout_fd, PollFlags::IN)];
    let wait_timeout = Timespec {
        tv_sec: 5,
        tv_nsec: 0,
    };
    let ready = rustix::event::poll(&mut pfds, Some(&wait_timeout))?;
    assert!(ready > 0, "stdout never became readable before SIGTERM");

    for id in 2..=130 {
        writeln!(stdin, r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)?;
    }
    let pad = " ".repeat(12 << 20);
    for id in 131..=133 {
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}{pad}"#
        )?;
    }
    stdin.flush()?;

    let raw_pid = i32::try_from(child.id())?;
    let pid = Pid::from_raw(raw_pid).ok_or("invalid child pid")?;
    let sent_at = Instant::now();
    kill_process(pid, Signal::TERM)?;

    let deadline = sent_at + Duration::from_secs(2);
    let status = loop {
        if let Some(st) = child.try_wait()? {
            break st;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("child did not exit within 2s after SIGTERM".into());
        }
        thread::sleep(Duration::from_millis(5));
    };
    let elapsed = sent_at.elapsed();
    drop(stdin);
    drop(stdout);

    assert!(
        status.success(),
        "expected clean exit 0 on SIGTERM, got {status:?}"
    );
    assert!(
        elapsed < Duration::from_secs(1),
        "expected SIGTERM exit strictly under 1.0s, got {elapsed:?}"
    );
    Ok(())
}

#[test]
fn binary_handles_unix_socket_stdout_slow_readers_stalls_and_sigterm()
-> Result<(), Box<dyn std::error::Error>> {
    use std::collections::HashSet;
    use std::io::{Read as _, Write as _};
    use std::net::Shutdown;
    use std::os::fd::{AsFd as _, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Instant;

    use rustix::event::{PollFd, PollFlags, Timespec};
    use rustix::process::{Pid, Signal, kill_process};

    #[derive(Clone, Copy)]
    enum StdinCloseMode {
        KeepOpen,
        CloseFd,
        ShutdownWrite,
    }

    #[derive(Clone, Copy)]
    struct SocketSlowCase {
        label: &'static str,
        close_mode: StdinCloseMode,
        chunk_bytes: usize,
        pause_ms: u64,
        paced_reads: usize,
    }

    fn spawn_with_sockets(
        assets_dir: &PathBuf,
    ) -> std::io::Result<(std::process::Child, UnixStream, UnixStream)> {
        with_spawn_lock(|| {
            let (parent_stdin, child_stdin) = UnixStream::pair()?;
            let (parent_stdout, child_stdout) = UnixStream::pair()?;
            let mut cmd = Command::new(env!("CARGO_BIN_EXE_caliper-mcp"));
            cmd.arg("--assets-dir")
                .arg(assets_dir)
                .env("HOME", "")
                .stdin(Stdio::from(OwnedFd::from(child_stdin)))
                .stdout(Stdio::from(OwnedFd::from(child_stdout)))
                .stderr(Stdio::piped());
            let child = cmd.spawn()?;
            Ok((child, parent_stdin, parent_stdout))
        })
    }

    fn fail_and_reap(child: &mut std::process::Child, msg: String) -> String {
        let _ = child.kill();
        let _ = child.wait();
        msg
    }

    let assets = repo_root().join("plugin/assets");
    let expected_html = Arc::new(fs::read_to_string(assets.join("workspace.html"))?);

    let run_socket_slow = |assets_dir: PathBuf,
                           expected_html: Arc<String>,
                           cfg: SocketSlowCase|
     -> Result<(), String> {
        let label = cfg.label;
        let (mut child, mut stdin, mut stdout) =
            spawn_with_sockets(&assets_dir).map_err(|e| format!("{label}: spawn failed: {e}"))?;

        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )
        .map_err(|e| format!("{label}: write resource failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("{label}: flush resource failed: {e}"))?;

        {
            let stdout_fd = stdout.as_fd();
            let mut pfds = [PollFd::new(&stdout_fd, PollFlags::IN)];
            let wait_timeout = Timespec {
                tv_sec: 5,
                tv_nsec: 0,
            };
            let ready = rustix::event::poll(&mut pfds, Some(&wait_timeout))
                .map_err(|e| format!("{label}: poll stdout failed: {e}"))?;
            if ready == 0 {
                return Err(fail_and_reap(
                    &mut child,
                    format!("{label}: stdout never became readable"),
                ));
            }
        }

        let (release_tx, release_rx) = mpsc::channel::<()>();
        let close_mode = cfg.close_mode;
        let writer_thread = thread::spawn(move || -> Result<(), String> {
            for id in 2..=130 {
                writeln!(stdin, r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)
                    .map_err(|e| format!("{label}: write ping {id} failed: {e}"))?;
            }
            let pad = " ".repeat(12 << 20);
            for id in 131..=133 {
                writeln!(
                    stdin,
                    r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}{pad}"#
                )
                .map_err(|e| format!("{label}: write padded ping {id} failed: {e}"))?;
            }
            stdin
                .flush()
                .map_err(|e| format!("{label}: flush saturated stdin failed: {e}"))?;
            match close_mode {
                StdinCloseMode::KeepOpen => {
                    let _ = release_rx.recv_timeout(Duration::from_secs(30));
                    drop(stdin);
                }
                StdinCloseMode::CloseFd => {
                    drop(stdin);
                }
                StdinCloseMode::ShutdownWrite => {
                    let _ = stdin.shutdown(Shutdown::Write);
                    let _ = release_rx.recv_timeout(Duration::from_secs(30));
                    drop(stdin);
                }
            }
            Ok(())
        });

        let mut acc = Vec::with_capacity(3_200_000);
        let mut line_start = 0usize;
        let mut seen_ids = HashSet::with_capacity(133);
        let mut resource_text: Option<String> = None;
        let mut buf = vec![0u8; 64 * 1024];
        let mut reads_done = 0usize;
        let loop_deadline = Instant::now() + Duration::from_secs(30);
        let per_read_timeout = Timespec {
            tv_sec: 5,
            tv_nsec: 0,
        };

        loop {
            if Instant::now() >= loop_deadline {
                let _ = release_tx.send(());
                let err = fail_and_reap(
                    &mut child,
                    format!(
                        "{label}: read loop exceeded 30s deadline (seen {}/133 ids, {} bytes)",
                        seen_ids.len(),
                        acc.len()
                    ),
                );
                let _ = writer_thread.join();
                return Err(err);
            }
            {
                let fd = stdout.as_fd();
                let mut rpfds = [PollFd::new(&fd, PollFlags::IN)];
                let ready = rustix::event::poll(&mut rpfds, Some(&per_read_timeout))
                    .map_err(|e| format!("{label}: poll stdout read failed: {e}"))?;
                if ready == 0 {
                    let _ = release_tx.send(());
                    let err = fail_and_reap(
                        &mut child,
                        format!(
                            "{label}: stdout read stalled for 5s (seen {}/133 ids, {} bytes)",
                            seen_ids.len(),
                            acc.len()
                        ),
                    );
                    let _ = writer_thread.join();
                    return Err(err);
                }
            }
            let pacing = reads_done < cfg.paced_reads;
            let read_len = if pacing { cfg.chunk_bytes } else { buf.len() };
            let n = stdout
                .read(&mut buf[..read_len])
                .map_err(|e| format!("{label}: read stdout failed: {e}"))?;
            if n == 0 {
                break;
            }
            reads_done += 1;
            acc.extend_from_slice(&buf[..n]);
            while let Some(rel_nl) = acc[line_start..].iter().position(|&b| b == b'\n') {
                let line_end = line_start + rel_nl;
                let parsed: Value = serde_json::from_slice(&acc[line_start..line_end])
                    .map_err(|e| format!("{label}: invalid JSON line: {e}"))?;
                let id = parsed["id"]
                    .as_u64()
                    .ok_or_else(|| format!("{label}: response missing numeric id"))?;
                if id == 1 {
                    resource_text = parsed["result"]["contents"][0]["text"]
                        .as_str()
                        .map(str::to_owned);
                }
                seen_ids.insert(id);
                line_start = line_end + 1;
            }
            if seen_ids.len() == 133 && matches!(close_mode, StdinCloseMode::KeepOpen) {
                let _ = release_tx.send(());
            }
            if pacing {
                thread::sleep(Duration::from_millis(cfg.pause_ms));
            }
        }

        let _ = release_tx.send(());
        writer_thread
            .join()
            .map_err(|_| format!("{label}: writer thread panicked"))??;

        let wait_start = Instant::now();
        let status = loop {
            if let Some(st) = child
                .try_wait()
                .map_err(|e| format!("{label}: try_wait failed: {e}"))?
            {
                break st;
            }
            if wait_start.elapsed() >= Duration::from_secs(3) {
                return Err(fail_and_reap(
                    &mut child,
                    format!("{label}: child did not exit within 3s after EOF"),
                ));
            }
            thread::sleep(Duration::from_millis(25));
        };

        if !status.success() {
            return Err(format!("{label}: expected exit 0, got {status:?}"));
        }
        if seen_ids.len() != 133 || !(1..=133).all(|id| seen_ids.contains(&id)) {
            return Err(format!(
                "{label}: expected all 133 complete responses, got {} (total bytes read: {})",
                seen_ids.len(),
                acc.len()
            ));
        }
        let Some(actual_html) = resource_text else {
            return Err(format!("{label}: missing resources/read HTML text"));
        };
        if actual_html != *expected_html {
            return Err(format!(
                "{label}: resources/read HTML mismatch ({} vs {} bytes)",
                actual_html.len(),
                expected_html.len()
            ));
        }
        Ok(())
    };

    let run_socket_stall = |assets_dir: PathBuf,
                            label: &'static str,
                            shutdown_only: bool|
     -> Result<(), String> {
        let (mut child, mut stdin, _unread_stdout) =
            spawn_with_sockets(&assets_dir).map_err(|e| format!("{label}: spawn failed: {e}"))?;
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )
        .map_err(|e| format!("{label}: write resource failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("{label}: flush resource failed: {e}"))?;
        thread::sleep(Duration::from_millis(150));
        for id in 2..=130 {
            writeln!(stdin, r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)
                .map_err(|e| format!("{label}: write ping {id} failed: {e}"))?;
        }
        let pad = " ".repeat(12 << 20);
        for id in 131..=133 {
            writeln!(
                stdin,
                r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}{pad}"#
            )
            .map_err(|e| format!("{label}: write padded ping {id} failed: {e}"))?;
        }
        stdin
            .flush()
            .map_err(|e| format!("{label}: flush stdin failed: {e}"))?;
        let _kept = if shutdown_only {
            let _ = stdin.shutdown(Shutdown::Write);
            Some(stdin)
        } else {
            drop(stdin);
            None
        };
        let start = Instant::now();
        let deadline = start + Duration::from_secs(4);
        let status = loop {
            if let Some(st) = child
                .try_wait()
                .map_err(|e| format!("{label}: try_wait failed: {e}"))?
            {
                break st;
            }
            if Instant::now() >= deadline {
                return Err(fail_and_reap(
                    &mut child,
                    format!("{label}: stalled socket did not exit within 4s"),
                ));
            }
            thread::sleep(Duration::from_millis(25));
        };
        if !status.success() {
            return Err(format!("{label}: expected exit 0, got {status:?}"));
        }
        if start.elapsed() >= Duration::from_millis(3500) {
            return Err(format!(
                "{label}: expected bounded exit < 3.5s, got {:?}",
                start.elapsed()
            ));
        }
        Ok(())
    };

    let run_socket_sigterm = |assets_dir: PathBuf| -> Result<(), String> {
        let (mut child, mut stdin, stdout) = spawn_with_sockets(&assets_dir)
            .map_err(|e| format!("socket-sigterm: spawn failed: {e}"))?;
        writeln!(
            stdin,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )
        .map_err(|e| format!("socket-sigterm: write resource failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("socket-sigterm: flush resource failed: {e}"))?;
        {
            let fd = stdout.as_fd();
            let mut pfds = [PollFd::new(&fd, PollFlags::IN)];
            let wait_timeout = Timespec {
                tv_sec: 5,
                tv_nsec: 0,
            };
            let ready = rustix::event::poll(&mut pfds, Some(&wait_timeout))
                .map_err(|e| format!("socket-sigterm: poll failed: {e}"))?;
            if ready == 0 {
                return Err(fail_and_reap(
                    &mut child,
                    "socket-sigterm: stdout never became readable".to_owned(),
                ));
            }
        }
        for id in 2..=130 {
            writeln!(stdin, r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#)
                .map_err(|e| format!("socket-sigterm: write ping {id} failed: {e}"))?;
        }
        let pad = " ".repeat(12 << 20);
        for id in 131..=133 {
            writeln!(
                stdin,
                r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}{pad}"#
            )
            .map_err(|e| format!("socket-sigterm: write padded ping {id} failed: {e}"))?;
        }
        stdin
            .flush()
            .map_err(|e| format!("socket-sigterm: flush failed: {e}"))?;
        let raw_pid = i32::try_from(child.id()).map_err(|e| e.to_string())?;
        let pid = Pid::from_raw(raw_pid).ok_or("socket-sigterm: invalid pid")?;
        let sent_at = Instant::now();
        kill_process(pid, Signal::TERM).map_err(|e| format!("socket-sigterm: kill failed: {e}"))?;
        let deadline = sent_at + Duration::from_secs(2);
        let status = loop {
            if let Some(st) = child
                .try_wait()
                .map_err(|e| format!("socket-sigterm: try_wait failed: {e}"))?
            {
                break st;
            }
            if Instant::now() >= deadline {
                return Err(fail_and_reap(
                    &mut child,
                    "socket-sigterm: child did not exit within 2s".to_owned(),
                ));
            }
            thread::sleep(Duration::from_millis(5));
        };
        let elapsed = sent_at.elapsed();
        drop(stdin);
        drop(stdout);
        if !status.success() {
            return Err(format!("socket-sigterm: expected exit 0, got {status:?}"));
        }
        if elapsed >= Duration::from_secs(1) {
            return Err(format!(
                "socket-sigterm: expected exit < 1.0s, got {elapsed:?}"
            ));
        }
        Ok(())
    };

    let slow_cases = vec![
        SocketSlowCase {
            label: "sock-64b-500ms-open-stdin",
            close_mode: StdinCloseMode::KeepOpen,
            chunk_bytes: 64,
            pause_ms: 500,
            paced_reads: 8,
        },
        SocketSlowCase {
            label: "sock-64b-500ms-closed-stdin",
            close_mode: StdinCloseMode::CloseFd,
            chunk_bytes: 64,
            pause_ms: 500,
            paced_reads: 8,
        },
        SocketSlowCase {
            label: "sock-64b-500ms-shutdown-wr",
            close_mode: StdinCloseMode::ShutdownWrite,
            chunk_bytes: 64,
            pause_ms: 500,
            paced_reads: 8,
        },
        SocketSlowCase {
            label: "sock-open-stdin-3s-pause-then-drain",
            close_mode: StdinCloseMode::KeepOpen,
            chunk_bytes: 64,
            pause_ms: 3000,
            paced_reads: 1,
        },
        #[cfg(target_vendor = "apple")]
        SocketSlowCase {
            label: "sock-1b-1000ms-open-stdin",
            close_mode: StdinCloseMode::KeepOpen,
            chunk_bytes: 1,
            pause_ms: 1000,
            paced_reads: 4,
        },
        #[cfg(target_vendor = "apple")]
        SocketSlowCase {
            label: "sock-1b-1000ms-closed-stdin",
            close_mode: StdinCloseMode::CloseFd,
            chunk_bytes: 1,
            pause_ms: 1000,
            paced_reads: 4,
        },
    ];

    let mut handles: Vec<thread::JoinHandle<Result<(), String>>> = Vec::new();
    for cfg in slow_cases {
        let assets_dir = assets.clone();
        let html = Arc::clone(&expected_html);
        handles.push(thread::spawn(move || {
            run_socket_slow(assets_dir, html, cfg)
        }));
    }
    {
        let assets_dir = assets.clone();
        handles.push(thread::spawn(move || {
            run_socket_stall(assets_dir, "sock-stall-close", false)
        }));
    }
    {
        let assets_dir = assets.clone();
        handles.push(thread::spawn(move || {
            run_socket_stall(assets_dir, "sock-stall-shutdown-wr", true)
        }));
    }
    {
        let assets_dir = assets.clone();
        handles.push(thread::spawn(move || run_socket_sigterm(assets_dir)));
    }

    for h in handles {
        let res = h.join().map_err(|_| "socket worker panicked")?;
        res?;
    }
    Ok(())
}

#[test]
fn binary_handles_shared_duplex_unix_socket_and_wouldblock_stdin()
-> Result<(), Box<dyn std::error::Error>> {
    use std::collections::HashSet;
    use std::io::{Read as _, Write as _};
    use std::net::Shutdown;
    use std::os::fd::{AsFd as _, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::process::{Command, Stdio};
    use std::time::Instant;

    use rustix::event::{PollFd, PollFlags, Timespec};
    use rustix::fs::{OFlags, fcntl_getfl};
    use rustix::process::{Pid, Signal, kill_process};

    fn spawn_duplex_socket(
        assets_dir: &PathBuf,
    ) -> std::io::Result<(std::process::Child, UnixStream, UnixStream)> {
        with_spawn_lock(|| {
            let (parent_sock, child_sock) = UnixStream::pair()?;
            let child_stdin = child_sock.try_clone()?;
            let child_stdout = child_sock.try_clone()?;
            let mut cmd = Command::new(env!("CARGO_BIN_EXE_caliper-mcp"));
            cmd.arg("--assets-dir")
                .arg(assets_dir)
                .env("HOME", "")
                .stdin(Stdio::from(OwnedFd::from(child_stdin)))
                .stdout(Stdio::from(OwnedFd::from(child_stdout)))
                .stderr(Stdio::piped());
            let child = cmd.spawn()?;
            Ok((child, parent_sock, child_sock))
        })
    }

    fn wait_readable(sock: &UnixStream, secs: i64) -> Result<bool, String> {
        let fd = sock.as_fd();
        let mut pfds = [PollFd::new(&fd, PollFlags::IN)];
        let timeout = Timespec {
            tv_sec: secs,
            tv_nsec: 0,
        };
        let ready = rustix::event::poll(&mut pfds, Some(&timeout))
            .map_err(|e| format!("poll failed: {e}"))?;
        Ok(ready > 0)
    }

    fn read_json_lines_until(
        sock: &mut UnixStream,
        acc: &mut Vec<u8>,
        line_start: &mut usize,
        seen: &mut HashSet<i64>,
        resource_text: &mut Option<String>,
        target_ids: usize,
        deadline: Instant,
    ) -> Result<(), String> {
        let mut buf = vec![0u8; 64 * 1024];
        while seen.len() < target_ids {
            if Instant::now() >= deadline {
                return Err(format!(
                    "timed out waiting for {target_ids} responses (seen {}/{target_ids}, {} bytes)",
                    seen.len(),
                    acc.len()
                ));
            }
            if !wait_readable(sock, 5)? {
                return Err(format!(
                    "socket read stalled for 5s (seen {}/{target_ids}, {} bytes)",
                    seen.len(),
                    acc.len()
                ));
            }
            let n = sock
                .read(&mut buf)
                .map_err(|e| format!("read failed: {e}"))?;
            if n == 0 {
                return Err(format!(
                    "premature EOF (seen {}/{target_ids}, {} bytes)",
                    seen.len(),
                    acc.len()
                ));
            }
            acc.extend_from_slice(&buf[..n]);
            while let Some(rel_nl) = acc[*line_start..].iter().position(|&b| b == b'\n') {
                let end = *line_start + rel_nl;
                let line = &acc[*line_start..end];
                *line_start = end + 1;
                if line.is_empty() {
                    continue;
                }
                let v: Value =
                    serde_json::from_slice(line).map_err(|e| format!("invalid JSON line: {e}"))?;
                if let Some(id) = v.get("id").and_then(Value::as_i64) {
                    seen.insert(id);
                    if id == 1 {
                        *resource_text = v
                            .pointer("/result/contents/0/text")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                    }
                }
            }
        }
        Ok(())
    }

    let assets = repo_root().join("plugin/assets");
    let expected_html = fs::read_to_string(assets.join("workspace.html"))?;

    // 1. Shared duplex AF_UNIX socket with stdout backpressure + split writes + post-drain ping.
    {
        let (child, mut peer, child_probe) = spawn_duplex_socket(&assets)?;
        drop(child_probe);
        writeln!(
            peer,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )?;
        peer.flush()?;
        assert!(
            wait_readable(&peer, 5)?,
            "duplex stdout never became readable"
        );
        thread::sleep(Duration::from_millis(100));

        // Split ping 2 across two writes 150 ms apart while stdout write holds O_NONBLOCK.
        peer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,")?;
        peer.flush()?;
        thread::sleep(Duration::from_millis(150));
        peer.write_all(b"\"method\":\"ping\"}\n")?;
        peer.flush()?;

        // Also split ping 3 across three writes while draining slowly.
        peer.write_all(b"{\"jsonrpc\":\"2.0\",")?;
        peer.flush()?;
        let mut slow_buf = [0u8; 64];
        let first_n = peer.read(&mut slow_buf)?;
        assert!(first_n > 0, "expected initial duplex stdout bytes");
        let mut acc = slow_buf[..first_n].to_vec();
        thread::sleep(Duration::from_millis(60));
        peer.write_all(b"\"id\":3,\"method\":")?;
        peer.flush()?;
        thread::sleep(Duration::from_millis(60));
        peer.write_all(b"\"ping\"}\n")?;
        peer.flush()?;

        let mut line_start = 0usize;
        let mut seen = HashSet::new();
        let mut resource_text = None;
        let deadline = Instant::now() + Duration::from_secs(15);
        read_json_lines_until(
            &mut peer,
            &mut acc,
            &mut line_start,
            &mut seen,
            &mut resource_text,
            3,
            deadline,
        )?;
        assert_eq!(
            resource_text.as_deref(),
            Some(expected_html.as_str()),
            "duplex workspace HTML must match verbatim"
        );

        // Peer must stay alive and handle ping 4 after stdout drains and restores flags.
        writeln!(peer, r#"{{"jsonrpc":"2.0","id":4,"method":"ping"}}"#)?;
        peer.flush()?;
        read_json_lines_until(
            &mut peer,
            &mut acc,
            &mut line_start,
            &mut seen,
            &mut resource_text,
            4,
            Instant::now() + Duration::from_secs(5),
        )?;
        assert_eq!(seen.len(), 4);
        peer.shutdown(Shutdown::Write)?;
        let output = child.wait_with_output()?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "duplex socket child must exit 0, got {:?}, stderr={stderr}",
            output.status
        );
        assert!(
            stderr.trim().is_empty(),
            "expected empty stderr, got: {stderr}"
        );
    }

    // 2. Shared duplex socket under saturated SIGTERM restores original descriptor flags.
    {
        let (mut child, mut peer, child_probe) = spawn_duplex_socket(&assets)?;
        let flags_before = fcntl_getfl(&child_probe)?;
        assert!(!flags_before.contains(OFlags::NONBLOCK));
        writeln!(
            peer,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )?;
        peer.flush()?;
        assert!(
            wait_readable(&peer, 5)?,
            "duplex sigterm stdout never became readable"
        );
        thread::sleep(Duration::from_millis(120));
        let pid = Pid::from_raw(i32::try_from(child.id())?).ok_or("invalid child pid")?;
        let start = Instant::now();
        kill_process(pid, Signal::TERM)?;
        let status = child.wait()?;
        let elapsed = start.elapsed();
        let flags_after = fcntl_getfl(&child_probe)?;
        drop(child_probe);
        drop(peer);
        assert!(
            status.success(),
            "duplex SIGTERM must exit 0, got {status:?}"
        );
        assert!(
            elapsed < Duration::from_secs(1),
            "duplex SIGTERM must exit < 1s, got {elapsed:?}"
        );
        assert!(
            !flags_after.contains(OFlags::NONBLOCK),
            "original descriptor flags must be restored after SIGTERM"
        );
    }

    // 2b. Shared duplex socket with saturated stdin + slow reader + shutdown(SHUT_WR).
    {
        let (child, mut peer, child_probe) = spawn_duplex_socket(&assets)?;
        drop(child_probe);
        writeln!(
            peer,
            r#"{{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{{"uri":"{WORKSPACE_URI}"}}}}"#
        )?;
        peer.flush()?;
        assert!(
            wait_readable(&peer, 5)?,
            "duplex slow stdout never became readable"
        );

        let mut peer_writer = peer.try_clone()?;
        let writer_thread = thread::spawn(move || -> Result<(), String> {
            for id in 2..=130 {
                writeln!(
                    peer_writer,
                    r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}"#
                )
                .map_err(|e| format!("duplex write ping {id} failed: {e}"))?;
            }
            let pad = " ".repeat(12 << 20);
            for id in 131..=133 {
                writeln!(
                    peer_writer,
                    r#"{{"jsonrpc":"2.0","id":{id},"method":"ping"}}{pad}"#
                )
                .map_err(|e| format!("duplex write padded ping {id} failed: {e}"))?;
            }
            peer_writer
                .flush()
                .map_err(|e| format!("duplex flush failed: {e}"))?;
            peer_writer
                .shutdown(Shutdown::Write)
                .map_err(|e| format!("duplex shutdown(SHUT_WR) failed: {e}"))?;
            Ok(())
        });

        let mut acc = Vec::with_capacity(3_200_000);
        let mut line_start = 0usize;
        let mut seen = HashSet::with_capacity(133);
        let mut resource_text = None;
        let mut chunk = [0u8; 64];
        for _ in 0..6 {
            assert!(wait_readable(&peer, 5)?, "duplex slow read stalled");
            let n = peer.read(&mut chunk)?;
            assert!(n > 0, "duplex slow read hit premature EOF");
            acc.extend_from_slice(&chunk[..n]);
            thread::sleep(Duration::from_millis(500));
        }
        read_json_lines_until(
            &mut peer,
            &mut acc,
            &mut line_start,
            &mut seen,
            &mut resource_text,
            133,
            Instant::now() + Duration::from_secs(25),
        )?;
        writer_thread
            .join()
            .map_err(|_| "duplex writer panicked")??;
        assert_eq!(
            resource_text.as_deref(),
            Some(expected_html.as_str()),
            "duplex saturated workspace HTML must match verbatim"
        );
        let output = child.wait_with_output()?;
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "duplex saturated child must exit 0, got {:?}, stderr={stderr}",
            output.status
        );
        assert!(
            stderr.trim().is_empty(),
            "expected empty stderr, got: {stderr}"
        );
    }

    // 3. In-process serve_stdio preserves partial lines across WouldBlock and Interrupted.
    {
        struct SplitWouldBlockReader {
            chunks: std::collections::VecDeque<std::io::Result<&'static [u8]>>,
        }
        impl std::io::Read for SplitWouldBlockReader {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                match self.chunks.pop_front() {
                    None => Ok(0),
                    Some(Ok(bytes)) => {
                        let n = bytes.len().min(out.len());
                        out[..n].copy_from_slice(&bytes[..n]);
                        Ok(n)
                    }
                    Some(Err(err)) => Err(err),
                }
            }
        }

        let reader = SplitWouldBlockReader {
            chunks: std::collections::VecDeque::from([
                Ok(&b"{\"jsonrpc\":\"2.0\","[..]),
                Err(std::io::Error::new(std::io::ErrorKind::WouldBlock, "again")),
                Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "eintr",
                )),
                Ok(&b"\"id\":42,\"method\":"[..]),
                Err(std::io::Error::new(
                    std::io::ErrorKind::WouldBlock,
                    "again2",
                )),
                Ok(&b"\"ping\"}\n"[..]),
            ]),
        };
        let (out_reader, out_writer) = std::io::pipe()?;
        let dir = temp_dir("wouldblock-stdin");
        let server = Arc::new(Server::new(&assets, Some(dir.join("recent.json")), None));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        rt.block_on(serve_stdio(server, reader, out_writer, CancelHandle::new()))?;
        let _ = fs::remove_dir_all(&dir);
        let mut out_reader = out_reader;
        let mut body = String::new();
        out_reader.read_to_string(&mut body)?;
        let resp: Value = serde_json::from_str(body.trim())?;
        assert_eq!(resp.get("id").and_then(Value::as_i64), Some(42));
        assert!(resp.get("error").is_none(), "unexpected error: {resp}");
    }

    // 4. Pre-set O_NONBLOCK pipe stdin handles split writes without losing partial bytes,
    //    and cancellation mid-line exits promptly without emitting a bogus parse error.
    {
        let (in_reader, mut in_writer) = std::io::pipe()?;
        let orig_flags = fcntl_getfl(&in_reader)?;
        rustix::fs::fcntl_setfl(&in_reader, orig_flags | OFlags::NONBLOCK)?;
        let (mut out_reader, out_writer) = std::io::pipe()?;
        let dir = temp_dir("nonblock-pipe-stdin");
        let server = Arc::new(Server::new(&assets, Some(dir.join("recent.json")), None));
        let cancel = CancelHandle::new();
        let cancel_bg = cancel.clone();
        let feeder = thread::spawn(move || -> std::io::Result<()> {
            in_writer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":99,")?;
            in_writer.flush()?;
            thread::sleep(Duration::from_millis(80));
            in_writer.write_all(b"\"method\":\"ping\"}\n")?;
            in_writer.flush()?;
            thread::sleep(Duration::from_millis(80));
            // Start a second partial line and cancel before it finishes.
            in_writer.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":100,")?;
            in_writer.flush()?;
            thread::sleep(Duration::from_millis(80));
            cancel_bg.cancel();
            thread::sleep(Duration::from_millis(120));
            drop(in_writer);
            Ok(())
        });
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        rt.block_on(serve_stdio(server, in_reader, out_writer, cancel))?;
        feeder.join().map_err(|_| "feeder panicked")??;
        let _ = fs::remove_dir_all(&dir);
        let mut body = String::new();
        out_reader.read_to_string(&mut body)?;
        let lines: Vec<&str> = body.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(
            lines.len(),
            1,
            "expected exactly 1 response (no parse error for cancelled partial line), got: {lines:?}"
        );
        let resp: Value = serde_json::from_str(lines[0])?;
        assert_eq!(resp.get("id").and_then(Value::as_i64), Some(99));
        assert!(resp.get("error").is_none(), "unexpected error: {resp}");
    }

    Ok(())
}
