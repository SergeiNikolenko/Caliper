//! Optional loopback-only development HTTP harness for local Playwright WebGL QA.

#[cfg(not(feature = "dev-http"))]
use crate::error::{McpError, McpResult};
#[cfg(not(feature = "dev-http"))]
use std::sync::Arc;

#[cfg(not(feature = "dev-http"))]
use crate::server::Server;
#[cfg(not(feature = "dev-http"))]
use crate::stdio::CancelHandle;

#[cfg(feature = "dev-http")]
mod enabled {
    use std::fs;
    use std::sync::Arc;
    use std::time::Duration;

    use bytes::Bytes;
    use http::{
        HeaderMap, HeaderValue, Method, Request as HttpRequest, Response as HttpResponse,
        StatusCode, header,
    };
    use http_body_util::{BodyExt as _, Full, Limited};
    use hyper::body::Incoming;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::{TokioIo, TokioTimer};
    use subtle::ConstantTimeEq as _;
    use tokio::net::TcpListener;
    use tokio::task::JoinSet;

    use crate::error::{McpError, McpResult};
    use crate::server::{Request as RpcRequest, Server, marshal_response_bytes};
    use crate::stdio::CancelHandle;

    pub const QA_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' blob:; worker-src blob:; child-src blob:; frame-src blob:; font-src 'self' data:;";
    const MAX_HTTP_BODY_BYTES: usize = 16 << 20;

    /// Loopback host and ephemeral bearer token for the dev-http server.
    #[derive(Debug, Clone)]
    pub struct DevHttpConfig {
        pub expected_host: String,
        pub ephemeral_token: String,
    }

    fn text_response(status: StatusCode, body: &str) -> HttpResponse<Full<Bytes>> {
        let mut resp = HttpResponse::new(Full::new(Bytes::from(body.to_owned())));
        *resp.status_mut() = status;
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
        resp.headers_mut().insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        resp
    }

    pub fn validate_loopback_addr(addr: &str) -> McpResult<(String, u16, String)> {
        let trimmed = addr.trim();
        let (host, port_str) = if let Some(rest) = trimmed.strip_prefix('[') {
            let Some((h, after)) = rest.split_once("]:") else {
                return Err(McpError::from(format!(
                    "dev-http must bind to loopback only, got \"{addr}\""
                )));
            };
            (h, after)
        } else {
            let Some((h, p)) = trimmed.rsplit_once(':') else {
                return Err(McpError::from(format!(
                    "dev-http must bind to loopback only, got \"{addr}\""
                )));
            };
            (h, p)
        };
        if !matches!(host, "127.0.0.1" | "localhost" | "::1") {
            return Err(McpError::from(format!(
                "dev-http must bind to loopback only, got \"{addr}\""
            )));
        }
        let port = port_str.parse::<u16>().map_err(|_| {
            McpError::from(format!(
                "dev-http must bind to loopback only, got \"{addr}\""
            ))
        })?;
        let expected_host = if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        };
        Ok((host.to_owned(), port, expected_host))
    }

    /// Evaluates a single dev-http request against loopback Host/Origin/token/CSP trust boundaries.
    pub fn handle_dev_http_bytes(
        srv: &Arc<Server>,
        cfg: &DevHttpConfig,
        method: &Method,
        path: &str,
        headers: &HeaderMap,
        body_bytes: &[u8],
        cancel: &CancelHandle,
    ) -> HttpResponse<Full<Bytes>> {
        let host_ok = headers
            .get(header::HOST)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|h| h == cfg.expected_host);
        if !host_ok {
            return text_response(StatusCode::FORBIDDEN, "forbidden host\n");
        }

        if path == "/api/mcp" {
            if *method != Method::POST {
                return text_response(StatusCode::METHOD_NOT_ALLOWED, "POST required\n");
            }
            let expected_origin = format!("http://{}", cfg.expected_host);
            if let Some(origin_val) = headers.get(header::ORIGIN) {
                let origin_ok = origin_val
                    .to_str()
                    .is_ok_and(|o| o.is_empty() || o == expected_origin);
                if !origin_ok {
                    return text_response(StatusCode::FORBIDDEN, "forbidden origin\n");
                }
            }
            let ct_ok = headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| {
                    ct.trim()
                        .to_ascii_lowercase()
                        .starts_with("application/json")
                });
            if !ct_ok {
                return text_response(
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "application/json required\n",
                );
            }
            let got_tok = headers
                .get("x-caliper-dev-token")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let tok_ok = got_tok.len() == cfg.ephemeral_token.len()
                && bool::from(got_tok.as_bytes().ct_eq(cfg.ephemeral_token.as_bytes()));
            if !tok_ok {
                return text_response(StatusCode::UNAUTHORIZED, "unauthorized\n");
            }
            let Ok(rpc_req) = serde_json::from_slice::<RpcRequest>(body_bytes) else {
                return text_response(StatusCode::BAD_REQUEST, "invalid JSON-RPC body\n");
            };
            let flag = cancel.flag();
            let rpc_resp = srv.handle_request(&rpc_req, Some(&flag));
            let encoded = marshal_response_bytes(&rpc_resp);
            let mut resp = HttpResponse::new(Full::new(Bytes::from(encoded)));
            *resp.status_mut() = StatusCode::OK;
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            resp.headers_mut().insert(
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            );
            return resp;
        }

        if path != "/" && path != "/index.html" {
            return text_response(StatusCode::NOT_FOUND, "404 page not found\n");
        }
        let html_bytes = if srv.workspace_html().is_empty() {
            match fs::read(srv.assets_dir().join("workspace.html")) {
                Ok(data) => data,
                Err(err) => {
                    return text_response(StatusCode::INTERNAL_SERVER_ERROR, &err.to_string());
                }
            }
        } else {
            srv.workspace_html().as_bytes().to_vec()
        };

        let mut resp = HttpResponse::new(Full::new(Bytes::from(html_bytes)));
        *resp.status_mut() = StatusCode::OK;
        resp.headers_mut().insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(QA_CSP),
        );
        resp.headers_mut().insert(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        );
        resp.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        resp
    }

    async fn serve_request(
        srv: Arc<Server>,
        cfg: Arc<DevHttpConfig>,
        cancel: CancelHandle,
        req: HttpRequest<Incoming>,
    ) -> Result<HttpResponse<Full<Bytes>>, std::convert::Infallible> {
        let (parts, body) = req.into_parts();
        let path = parts.uri.path().to_owned();
        let method = parts.method;
        let headers = parts.headers;
        let body_bytes = if path == "/api/mcp" {
            match Limited::new(body, MAX_HTTP_BODY_BYTES).collect().await {
                Ok(collected) => collected.to_bytes().to_vec(),
                Err(_) => {
                    return Ok(text_response(
                        StatusCode::BAD_REQUEST,
                        "invalid JSON-RPC body\n",
                    ));
                }
            }
        } else {
            Vec::new()
        };
        let resp = tokio::task::spawn_blocking(move || {
            handle_dev_http_bytes(&srv, &cfg, &method, &path, &headers, &body_bytes, &cancel)
        })
        .await
        .unwrap_or_else(|_| text_response(StatusCode::INTERNAL_SERVER_ERROR, "operation failed\n"));
        Ok(resp)
    }

    pub async fn serve_dev_http(
        srv: Arc<Server>,
        addr: &str,
        cancel: CancelHandle,
    ) -> McpResult<()> {
        let (_host, _port, expected_host) = validate_loopback_addr(addr)?;
        let mut tok_bytes = [0u8; 32];
        getrandom::fill(&mut tok_bytes)
            .map_err(|err| McpError::from(format!("random token error: {err}")))?;
        let ephemeral_token = hex::encode(tok_bytes);
        let cfg = Arc::new(DevHttpConfig {
            expected_host: expected_host.clone(),
            ephemeral_token: ephemeral_token.clone(),
        });

        let listener = TcpListener::bind(&expected_host)
            .await
            .map_err(|err| McpError::from(format!("bind {expected_host}: {err}")))?;
        eprintln!("caliper dev-http listening on http://{expected_host} token={ephemeral_token}");

        let mut cancel_rx = cancel.subscribe();
        let mut conns: JoinSet<()> = JoinSet::new();

        loop {
            tokio::select! {
                changed = cancel_rx.changed() => {
                    if changed.is_ok() && *cancel_rx.borrow() {
                        break;
                    }
                }
                accept_res = listener.accept() => {
                    let Ok((stream, _)) = accept_res else {
                        continue;
                    };
                    let io = TokioIo::new(stream);
                    let srv_c = Arc::clone(&srv);
                    let cfg_c = Arc::clone(&cfg);
                    let cancel_c = cancel.clone();
                    conns.spawn(async move {
                        let service = service_fn(move |req| {
                            serve_request(
                                Arc::clone(&srv_c),
                                Arc::clone(&cfg_c),
                                cancel_c.clone(),
                                req,
                            )
                        });
                        let mut builder = http1::Builder::new();
                        builder
                            .timer(TokioTimer::new())
                            .header_read_timeout(Duration::from_secs(10));
                        let _ = builder.serve_connection(io, service).await;
                    });
                }
            }
        }

        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            while conns.join_next().await.is_some() {}
        })
        .await;
        Ok(())
    }
}

#[cfg(feature = "dev-http")]
pub use enabled::{
    DevHttpConfig, QA_CSP, handle_dev_http_bytes, serve_dev_http, validate_loopback_addr,
};

#[cfg(not(feature = "dev-http"))]
#[allow(clippy::unused_async)]
pub async fn serve_dev_http(
    _srv: Arc<Server>,
    _addr: &str,
    _cancel: CancelHandle,
) -> McpResult<()> {
    Err(McpError::from(
        "dev-http is disabled in production builds; rebuild with --features dev-http for local QA"
            .to_owned(),
    ))
}
