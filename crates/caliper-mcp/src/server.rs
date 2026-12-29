//! JSON-RPC 2.0 MCP server dispatching all Caliper tools and workspace resources.

use crate::error::{McpError, McpResult};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use caliper_macos::{ActionRequest as MacosActionRequest, Bridge as MacosBridge};
use caliper_session::{
    ActionOutcome, Manager, OpenOptions, OpenResult, SessionAuth, SessionClose, TabSyncRequest,
    sanitize_public_error,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::finite::{to_json_string_checked, to_json_vec_checked, to_value_checked};
use crate::tools::{
    RESOURCE_MIME_TYPE, SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_TITLE, SERVER_VERSION,
    WORKSPACE_URI, bundled_example_filename, resource_definitions, tool_definitions,
};

#[derive(Debug, Clone, Deserialize)]
pub struct Request {
    #[serde(default)]
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct Response {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RpcError {
    pub code: i32,
    pub message: String,
}

pub struct Server {
    manager: Manager,
    mac_bridge: MacosBridge,
    icon_uri: String,
    workspace_html: String,
}

impl Server {
    /// Creates a new MCP server using the provided assets directory and optional recent-files path.
    #[must_use]
    pub fn new(
        assets_dir: impl AsRef<Path>,
        recent_path: Option<PathBuf>,
        mac_bridge: Option<MacosBridge>,
    ) -> Self {
        let assets = assets_dir.as_ref();
        let icon_uri = fs::read(assets.join("composer-icon.svg"))
            .ok()
            .filter(|svg| !svg.is_empty())
            .map_or_else(String::new, |svg| {
                format!("data:image/svg+xml;base64,{}", BASE64.encode(svg))
            });
        let workspace_html = fs::read_to_string(assets.join("workspace.html")).unwrap_or_default();
        Self {
            manager: Manager::new(assets, recent_path),
            mac_bridge: mac_bridge.unwrap_or_default(),
            icon_uri,
            workspace_html,
        }
    }

    #[cfg(feature = "dev-http")]
    #[must_use]
    pub fn assets_dir(&self) -> &Path {
        self.manager.effective_assets_dir()
    }

    #[cfg(feature = "dev-http")]
    #[must_use]
    pub fn workspace_html(&self) -> &str {
        &self.workspace_html
    }

    pub fn close(&self) {
        self.manager.close();
    }

    fn icons(&self) -> Option<Value> {
        if self.icon_uri.is_empty() {
            return None;
        }
        Some(json!([{
            "src": self.icon_uri,
            "mimeType": "image/svg+xml",
            "sizes": ["any"],
        }]))
    }

    /// Dispatches a single JSON-RPC request and produces a JSON-RPC response.
    #[must_use]
    pub fn handle_request(&self, req: &Request, cancel: Option<&AtomicBool>) -> Response {
        let id = req.id.clone();
        match req.method.as_str() {
            "initialize" => Response {
                jsonrpc: "2.0",
                id,
                result: Some(self.handle_initialize(&req.params)),
                error: None,
            },
            "ping" => Response {
                jsonrpc: "2.0",
                id,
                result: Some(json!({})),
                error: None,
            },
            "tools/list" => {
                let icons = self.icons();
                Response {
                    jsonrpc: "2.0",
                    id,
                    result: Some(json!({ "tools": tool_definitions(icons.as_ref()) })),
                    error: None,
                }
            }
            "resources/list" => Response {
                jsonrpc: "2.0",
                id,
                result: Some(json!({ "resources": resource_definitions() })),
                error: None,
            },
            "resources/templates/list" => Response {
                jsonrpc: "2.0",
                id,
                result: Some(json!({ "resourceTemplates": [] })),
                error: None,
            },
            "resources/read" => match self.handle_resource_read(&req.params) {
                Ok(res) => Response {
                    jsonrpc: "2.0",
                    id,
                    result: Some(res),
                    error: None,
                },
                Err(msg) => Response {
                    jsonrpc: "2.0",
                    id,
                    result: None,
                    error: Some(RpcError {
                        code: -32602,
                        message: msg.to_string(),
                    }),
                },
            },
            "tools/call" => match self.handle_tool_call(&req.params, cancel) {
                Ok(res) => Response {
                    jsonrpc: "2.0",
                    id,
                    result: Some(res),
                    error: None,
                },
                Err(rpc_err) => Response {
                    jsonrpc: "2.0",
                    id,
                    result: None,
                    error: Some(rpc_err),
                },
            },
            other => Response {
                jsonrpc: "2.0",
                id,
                result: None,
                error: Some(RpcError {
                    code: -32601,
                    message: format!("method not found: {other}"),
                }),
            },
        }
    }

    fn handle_initialize(&self, params: &Value) -> Value {
        let proto = params
            .get("protocolVersion")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("2025-11-25");
        let mut server_info = Map::new();
        server_info.insert("name".to_owned(), Value::String(SERVER_NAME.to_owned()));
        server_info.insert("title".to_owned(), Value::String(SERVER_TITLE.to_owned()));
        server_info.insert(
            "version".to_owned(),
            Value::String(SERVER_VERSION.to_owned()),
        );
        if let Some(icons) = self.icons() {
            server_info.insert("icons".to_owned(), icons);
        }
        json!({
            "protocolVersion": proto,
            "capabilities": {
                "tools": { "listChanged": true },
                "resources": { "listChanged": true },
            },
            "serverInfo": Value::Object(server_info),
            "instructions": SERVER_INSTRUCTIONS,
        })
    }

    fn handle_resource_read(&self, params: &Value) -> McpResult<Value> {
        let uri = params.get("uri").and_then(Value::as_str).unwrap_or("");
        if uri != WORKSPACE_URI {
            return Err(McpError::from("unknown resource URI".to_owned()));
        }
        let html_text = if self.workspace_html.is_empty() {
            let html_path = self.manager.effective_assets_dir().join("workspace.html");
            fs::read_to_string(html_path)
                .map_err(|_| McpError::from("workspace bundle not found".to_owned()))?
        } else {
            self.workspace_html.clone()
        };
        Ok(json!({
            "contents": [{
                "uri": WORKSPACE_URI,
                "mimeType": RESOURCE_MIME_TYPE,
                "text": html_text,
                "_meta": {
                    "ui": {
                        "csp": {
                            "connectDomains": ["blob:"],
                            "resourceDomains": ["blob:", "data:"],
                            "frameDomains": ["blob:"],
                        },
                        "permissions": {
                            "clipboardWrite": {},
                        },
                        "prefersBorder": false,
                    },
                    "openai/ui": {
                        "availableDisplayModes": ["inline", "fullscreen"],
                        "preferredDisplayMode": "fullscreen",
                    },
                },
            }],
        }))
    }

    fn open_tool_result(res: &OpenResult) -> Value {
        let mut public = Map::new();
        public.insert(
            "sessionId".to_owned(),
            Value::String(res.session_id.clone()),
        );
        public.insert("reused".to_owned(), Value::Bool(res.reused));
        public.insert(
            "displayMode".to_owned(),
            Value::String(res.display_mode.clone()),
        );
        public.insert(
            "requestedDisplayMode".to_owned(),
            Value::String(res.display_mode.clone()),
        );
        let public_docs_val = match to_value_checked(&res.public_documents) {
            Ok(v) => v,
            Err(err) => return tool_error(&format!("could not encode viewer summary: {err}")),
        };
        public.insert("documents".to_owned(), public_docs_val);
        if !res.entrypoint.is_empty() {
            public.insert(
                "entrypoint".to_owned(),
                Value::String(res.entrypoint.clone()),
            );
        }
        let public_val = Value::Object(public);
        let summary_json = match to_json_string_checked(&public_val) {
            Ok(s) => s,
            Err(err) => return tool_error(&format!("could not encode viewer summary: {err}")),
        };
        let docs_val = match to_value_checked(&res.documents) {
            Ok(v) => v,
            Err(err) => return tool_error(&format!("could not encode viewer summary: {err}")),
        };
        let mut meta = Map::new();
        meta.insert(
            "session".to_owned(),
            json!({
                "sessionId": res.session_id,
                "token": res.token,
                "presentationId": res.presentation_id,
                "docsVersion": res.docs_version,
            }),
        );
        meta.insert("documents".to_owned(), docs_val);
        if !res.inline_bytes.is_empty() {
            let inline_val = match to_value_checked(&res.inline_bytes) {
                Ok(v) => v,
                Err(err) => return tool_error(&format!("could not encode viewer summary: {err}")),
            };
            meta.insert("inlineBytes".to_owned(), inline_val);
        }
        json!({
            "content": [{
                "type": "text",
                "text": summary_json,
                "annotations": { "audience": ["assistant"] },
            }],
            "structuredContent": public_val,
            "_meta": Value::Object(meta),
        })
    }

    fn handle_tool_call(
        &self,
        params: &Value,
        cancel: Option<&AtomicBool>,
    ) -> Result<Value, RpcError> {
        let Some(obj) = params.as_object() else {
            return Err(RpcError {
                code: -32602,
                message: "invalid tools/call params".to_owned(),
            });
        };
        let Some(name) = obj.get("name").and_then(Value::as_str) else {
            return Err(RpcError {
                code: -32602,
                message: "invalid tools/call params".to_owned(),
            });
        };
        let arguments = obj
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        let meta = obj.get("_meta").and_then(Value::as_object);

        match name {
            "caliper.open_viewer" => Ok(self.call_open_viewer(&arguments, cancel)),
            "caliper.open_file" => Ok(self.call_open_file(&arguments, meta, cancel)),
            "caliper.open_tab" | "caliper.open_app" => {
                let entry = if name == "caliper.open_app" {
                    "global"
                } else {
                    "thread"
                };
                match self.manager.open(
                    OpenOptions {
                        empty: true,
                        display_mode: "fullscreen".to_owned(),
                        entrypoint: entry.to_owned(),
                        ..OpenOptions::default()
                    },
                    cancel,
                ) {
                    Ok(res) => Ok(Self::open_tool_result(&res)),
                    Err(err) => Ok(tool_error(err.as_str())),
                }
            }
            "caliper.observe_viewer" => Ok(self.call_observe_viewer(&arguments)),
            "caliper.control_viewer" => Ok(self.call_control_viewer(&arguments, cancel)),
            "caliper.viewer_exchange" => Ok(self.handle_exchange(&arguments, cancel)),
            "caliper.recent_files" => Ok(self.call_recent_files(&arguments)),
            "caliper.open_recent" => Ok(self.call_open_recent(&arguments, cancel)),
            other => Err(RpcError {
                code: -32602,
                message: format!("unknown tool: {other}"),
            }),
        }
    }

    fn call_open_viewer(&self, args_val: &Value, cancel: Option<&AtomicBool>) -> Value {
        #[derive(Deserialize)]
        struct Args {
            #[serde(default)]
            file: String,
            #[serde(rename = "additionalFiles", default)]
            additional_files: Vec<String>,
            #[serde(default)]
            example: String,
            #[serde(rename = "displayMode", default)]
            display_mode: String,
            #[serde(rename = "openRequestId", default)]
            open_request_id: String,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("invalid open_viewer arguments");
        };
        if (args.file.is_empty() && args.example.is_empty())
            || (!args.file.is_empty() && !args.example.is_empty())
        {
            return tool_error("provide exactly one of file or example");
        }
        let mut paths = Vec::with_capacity(1 + args.additional_files.len());
        if args.example.is_empty() {
            paths.push(args.file);
        } else {
            let Some(ex_file) = bundled_example_filename(&args.example) else {
                return tool_error("unknown example; use calibration-cube or dovetail-assembly");
            };
            paths.push(
                self.manager
                    .effective_assets_dir()
                    .join("examples")
                    .join(ex_file)
                    .to_string_lossy()
                    .into_owned(),
            );
        }
        paths.extend(args.additional_files);
        match self.manager.open(
            OpenOptions {
                paths,
                display_mode: args.display_mode,
                open_request_id: args.open_request_id,
                ..OpenOptions::default()
            },
            cancel,
        ) {
            Ok(res) => Self::open_tool_result(&res),
            Err(err) => tool_error(err.as_str()),
        }
    }

    fn call_open_file(
        &self,
        args_val: &Value,
        meta: Option<&Map<String, Value>>,
        cancel: Option<&AtomicBool>,
    ) -> Value {
        #[derive(Deserialize)]
        struct FileArg {
            #[serde(default)]
            name: String,
            #[serde(rename = "resourceUri", default)]
            resource_uri: String,
        }
        #[derive(Deserialize)]
        struct Args {
            #[serde(default)]
            file: Option<FileArg>,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("file metadata is required");
        };
        let Some(file_arg) = args.file.filter(|f| !f.name.is_empty()) else {
            return tool_error("file metadata is required");
        };
        let host_path = meta
            .and_then(|m| m.get("openai/resource"))
            .and_then(Value::as_object)
            .and_then(|r| r.get("path"))
            .and_then(Value::as_str)
            .filter(|p| Path::new(p).is_absolute());

        let Some(host_path) = host_path else {
            return json!({
                "content": [{ "type": "text", "text": format!("Opening {} in Caliper.", file_arg.name) }],
                "structuredContent": {
                    "fileInput": {
                        "name": file_arg.name,
                        "resourceUri": file_arg.resource_uri,
                    },
                },
            });
        };
        match self.manager.open(
            OpenOptions {
                paths: vec![host_path.to_owned()],
                display_mode: "fullscreen".to_owned(),
                entrypoint: "file".to_owned(),
                fast_open: true,
                ..OpenOptions::default()
            },
            cancel,
        ) {
            Ok(res) => Self::open_tool_result(&res),
            Err(err) => tool_error(err.as_str()),
        }
    }

    fn call_observe_viewer(&self, args_val: &Value) -> Value {
        let session_id = args_val
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if session_id.is_empty() {
            return tool_error("sessionId is required");
        }
        let obs = match self.manager.observe(session_id) {
            Ok(obs) => obs,
            Err(err) => return tool_error(err.as_str()),
        };
        let obs_val = Value::Object(obs);
        let encoded = match to_json_string_checked(&obs_val) {
            Ok(s) => s,
            Err(err) => return tool_error(&format!("could not encode observation: {err}")),
        };
        json!({
            "content": [{ "type": "text", "text": encoded }],
            "structuredContent": obs_val,
        })
    }

    fn call_control_viewer(&self, args_val: &Value, cancel: Option<&AtomicBool>) -> Value {
        #[derive(Deserialize)]
        struct Args {
            #[serde(rename = "sessionId", default)]
            session_id: String,
            #[serde(rename = "waitMs", default)]
            wait_ms: Option<i64>,
            #[serde(default)]
            action: Option<Map<String, Value>>,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("sessionId and action are required");
        };
        let Some(action) = args.action else {
            return tool_error("sessionId and action are required");
        };
        if args.session_id.is_empty() {
            return tool_error("sessionId and action are required");
        }
        let default_wait = if action.get("type").and_then(Value::as_str) == Some("capture_scene") {
            25_000_u64
        } else {
            12_000_u64
        };
        let wait_ms = args.wait_ms.map_or(default_wait, |raw| {
            u64::try_from(raw.clamp(0, 30_000)).unwrap_or(0)
        });

        let mut out =
            match self
                .manager
                .enqueue_and_wait(&args.session_id, &action, wait_ms, cancel)
            {
                Ok(out) => out,
                Err(err) => return tool_error(err.as_str()),
            };

        let is_failed = out.get("status").and_then(Value::as_str) == Some("failed");
        let img_b64 = out
            .get_mut("result")
            .and_then(Value::as_object_mut)
            .and_then(|res_map| {
                let has_non_empty = res_map
                    .get("imageBase64")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.is_empty());
                if has_non_empty {
                    res_map
                        .remove("imageBase64")
                        .and_then(|v| v.as_str().map(str::to_owned))
                } else {
                    None
                }
            });

        let out_val = Value::Object(out);
        let encoded = match to_json_string_checked(&out_val) {
            Ok(s) => s,
            Err(err) => return tool_error(&format!("could not encode control result: {err}")),
        };

        let mut content = vec![json!({ "type": "text", "text": encoded })];
        if let Some(img) = img_b64 {
            content.push(json!({
                "type": "image",
                "data": img,
                "mimeType": "image/png",
            }));
        }
        let mut resp = Map::new();
        resp.insert("content".to_owned(), Value::Array(content));
        resp.insert("structuredContent".to_owned(), out_val);
        if is_failed {
            resp.insert("isError".to_owned(), Value::Bool(true));
        }
        Value::Object(resp)
    }

    fn call_recent_files(&self, args_val: &Value) -> Value {
        #[derive(Deserialize)]
        struct Args {
            #[serde(rename = "sessionId", default)]
            session_id: String,
            #[serde(default)]
            token: String,
            #[serde(rename = "presentationId", default)]
            presentation_id: String,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("invalid recent_files arguments");
        };
        match self.manager.recent_files_authorized(
            &args.session_id,
            &args.token,
            &args.presentation_id,
        ) {
            Ok(files) => match to_value_checked(&files) {
                Ok(files_val) => json!({
                    "content": [],
                    "_meta": { "payload": { "files": files_val } },
                }),
                Err(err) => tool_error(&format!("could not encode recent files: {err}")),
            },
            Err(err) => tool_error(err.as_str()),
        }
    }

    fn call_open_recent(&self, args_val: &Value, cancel: Option<&AtomicBool>) -> Value {
        #[derive(Deserialize)]
        struct Args {
            #[serde(rename = "sessionId", default)]
            session_id: String,
            #[serde(default)]
            token: String,
            #[serde(rename = "presentationId", default)]
            presentation_id: String,
            #[serde(default)]
            path: String,
            #[serde(default)]
            example: String,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("invalid open_recent arguments");
        };
        if let Err(err) =
            self.manager
                .authorize(&args.session_id, &args.token, &args.presentation_id)
        {
            return tool_error(err.as_str());
        }
        let target_path = if !args.example.is_empty() {
            let Some(ex_file) = bundled_example_filename(&args.example) else {
                return tool_error("unknown example");
            };
            self.manager
                .effective_assets_dir()
                .join("examples")
                .join(ex_file)
                .to_string_lossy()
                .into_owned()
        } else if !args.path.is_empty() {
            let Some(real) = self.manager.is_recent_path_authorized(
                &args.session_id,
                &args.token,
                &args.presentation_id,
                &args.path,
            ) else {
                return tool_error("file is not in Caliper recent files");
            };
            real
        } else {
            return tool_error("provide path or example");
        };

        match self
            .manager
            .add_files(&args.session_id, &[target_path], cancel)
        {
            Ok((docs, added)) => match (to_value_checked(&docs), to_value_checked(&added)) {
                (Ok(docs_val), Ok(added_val)) => json!({
                    "content": [],
                    "_meta": {
                        "payload": {
                            "documents": docs_val,
                            "added": added_val,
                        },
                    },
                }),
                (Err(err), _) | (_, Err(err)) => {
                    tool_error(&format!("could not encode documents: {err}"))
                }
            },
            Err(err) => tool_error(err.as_str()),
        }
    }

    fn handle_exchange(&self, args_val: &Value, cancel: Option<&AtomicBool>) -> Value {
        #[derive(Deserialize)]
        struct FileActionArg {
            #[serde(rename = "type", default)]
            action_type: String,
            #[serde(rename = "documentId", default)]
            document_id: String,
            #[serde(rename = "targetId", default)]
            target_id: String,
        }
        #[derive(Deserialize)]
        struct Args {
            #[serde(rename = "sessionId", default)]
            session_id: String,
            #[serde(default)]
            token: String,
            #[serde(rename = "presentationId", default)]
            presentation_id: String,
            #[serde(default)]
            close: bool,
            #[serde(default)]
            source: bool,
            #[serde(default)]
            companion: String,
            #[serde(default)]
            asset: String,
            #[serde(default)]
            reload: bool,
            #[serde(rename = "documentId", default)]
            document_id: String,
            #[serde(default)]
            offset: i64,
            #[serde(rename = "chunkBytes", default)]
            chunk_bytes: usize,
            #[serde(default)]
            state: Option<Map<String, Value>>,
            #[serde(default)]
            completed: Option<ActionOutcome>,
            #[serde(rename = "tabSync", default)]
            tab_sync: Option<TabSyncRequest>,
            #[serde(rename = "knownDocsVersion", default)]
            known_docs_version: Option<u64>,
            #[serde(rename = "fileAction", default)]
            file_action: Option<FileActionArg>,
        }
        let Ok(args) = serde_json::from_value::<Args>(args_val.clone()) else {
            return tool_error("sessionId, token, and presentationId are required");
        };
        if args.session_id.is_empty() || args.token.is_empty() || args.presentation_id.is_empty() {
            return tool_error("sessionId, token, and presentationId are required");
        }
        let auth = SessionAuth {
            session_id: &args.session_id,
            token: &args.token,
            presentation_id: &args.presentation_id,
        };

        let private_ok = |payload: Value| -> Value {
            json!({
                "content": [],
                "_meta": { "payload": payload },
            })
        };

        if args.source {
            return match self.manager.read_source_chunk(
                auth,
                &args.document_id,
                args.offset,
                args.chunk_bytes,
                cancel,
            ) {
                Ok(chunk) => match to_value_checked(&chunk) {
                    Ok(v) => private_ok(v),
                    Err(err) => tool_error(&format!("could not encode chunk: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }
        if !args.companion.is_empty() {
            return match self.manager.read_companion_chunk(
                auth,
                &args.document_id,
                &args.companion,
                args.offset,
                args.chunk_bytes,
                cancel,
            ) {
                Ok(chunk) => match to_value_checked(&chunk) {
                    Ok(v) => private_ok(v),
                    Err(err) => tool_error(&format!("could not encode chunk: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }
        if !args.asset.is_empty() {
            return match self.manager.read_asset_chunk(
                &args.session_id,
                &args.token,
                &args.presentation_id,
                &args.asset,
                args.offset,
                args.chunk_bytes,
            ) {
                Ok(chunk) => match to_value_checked(&chunk) {
                    Ok(v) => private_ok(v),
                    Err(err) => tool_error(&format!("could not encode chunk: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }
        if args.reload {
            return match self.manager.reload_document(
                &args.session_id,
                &args.token,
                &args.presentation_id,
                &args.document_id,
                cancel,
            ) {
                Ok(doc) => match to_value_checked(&doc) {
                    Ok(v) => private_ok(json!({ "document": v })),
                    Err(err) => tool_error(&format!("could not encode document: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }
        if let Some(ref tab_sync) = args.tab_sync {
            return match self.manager.sync_tabs(
                &args.session_id,
                &args.token,
                &args.presentation_id,
                tab_sync,
            ) {
                Ok((docs, docs_ver)) => match to_value_checked(&docs) {
                    Ok(v) => private_ok(json!({ "documents": v, "docsVersion": docs_ver })),
                    Err(err) => tool_error(&format!("could not encode documents: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }
        if let Some(ref fa) = args.file_action {
            let doc_path = match self.manager.document_path(
                &args.session_id,
                &args.token,
                &args.presentation_id,
                &fa.document_id,
            ) {
                Ok(p) => p,
                Err(err) => return tool_error(err.as_str()),
            };
            let act_req = MacosActionRequest {
                action_type: fa.action_type.clone(),
                target_id: fa.target_id.clone(),
            };
            return match self.mac_bridge.execute(
                Path::new(&doc_path),
                &act_req,
                |canonical| {
                    self.manager.is_path_authorized(
                        &args.session_id,
                        &args.token,
                        &args.presentation_id,
                        canonical,
                    )
                },
                cancel,
            ) {
                Ok(act_res) => match to_value_checked(&act_res) {
                    Ok(v) => private_ok(v),
                    Err(err) => tool_error(&format!("could not encode action result: {err}")),
                },
                Err(err) => tool_error(err.as_str()),
            };
        }

        let close_mode = if args.close {
            SessionClose::Close
        } else {
            SessionClose::KeepOpen
        };
        match self.manager.exchange_state(
            auth,
            close_mode,
            args.state.as_ref(),
            args.completed.as_ref(),
            args.known_docs_version,
        ) {
            Ok(reply) => match to_value_checked(&reply) {
                Ok(v) => private_ok(v),
                Err(err) => tool_error(&format!("could not encode exchange reply: {err}")),
            },
            Err(err) => tool_error(err.as_str()),
        }
    }
}

#[must_use]
pub fn tool_error(msg: &str) -> Value {
    json!({
        "isError": true,
        "content": [{ "type": "text", "text": sanitize_public_error(msg) }],
    })
}

/// Serializes a JSON-RPC Response with non-finite float rejection and static fallback.
#[must_use]
pub fn marshal_response_bytes(resp: &Response) -> Vec<u8> {
    let mut data = match to_json_vec_checked(resp) {
        Ok(bytes) => bytes,
        Err(err) => {
            let fallback = Response {
                jsonrpc: "2.0",
                id: resp.id.clone(),
                result: None,
                error: Some(RpcError {
                    code: -32603,
                    message: format!("response serialization failed: {err}"),
                }),
            };
            to_json_vec_checked(&fallback).unwrap_or_else(|_| {
                br#"{"jsonrpc":"2.0","error":{"code":-32603,"message":"response serialization failed"}}"#
                    .to_vec()
            })
        }
    };
    data.push(b'\n');
    data
}

/// Locates the Caliper runtime assets directory from flag, env var, executable sibling, or CWD.
pub fn resolve_assets_dir(explicit: &str) -> McpResult<PathBuf> {
    if !explicit.is_empty() {
        let p = PathBuf::from(explicit);
        return if p.is_absolute() {
            Ok(p)
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(p))
                .map_err(|err| McpError::from(err.to_string()))
        };
    }
    if let Ok(env_dir) = std::env::var("CALIPER_ASSETS_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if fs::metadata(&p).is_ok_and(|m| m.is_dir()) {
                return if p.is_absolute() {
                    Ok(p)
                } else {
                    std::env::current_dir()
                        .map(|cwd| cwd.join(p))
                        .map_err(|err| McpError::from(err.to_string()))
                };
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let resolved = fs::canonicalize(&exe).unwrap_or(exe);
        if let Some(parent) = resolved.parent() {
            let candidate = parent.join("..").join("assets");
            if fs::metadata(&candidate).is_ok_and(|m| m.is_dir()) {
                return Ok(fs::canonicalize(&candidate).unwrap_or(candidate));
            }
        }
    }
    let cwd = std::env::current_dir().map_err(|err| McpError::from(err.to_string()))?;
    for rel in ["assets", "plugin/assets"] {
        let candidate = cwd.join(rel);
        if fs::metadata(&candidate).is_ok_and(|m| m.is_dir()) {
            return Ok(candidate);
        }
    }
    Err(McpError::from(
        "could not locate Caliper assets directory".to_owned(),
    ))
}
