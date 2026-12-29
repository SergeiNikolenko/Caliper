//! Caliper MCP server library (JSON-RPC 2.0, stdio transport, optional dev-http harness).

#![forbid(unsafe_code)]

pub mod dev_http;
pub mod error;
mod finite;
mod server;
mod stdio;
mod tools;

pub use error::{McpError, McpResult};
pub use finite::to_json_vec_checked;
pub use server::{Request, Response, RpcError, Server, marshal_response_bytes, resolve_assets_dir};
pub use stdio::{CancelHandle, serve_stdio};
pub use tools::{SERVER_NAME, SERVER_VERSION, WORKSPACE_URI};
