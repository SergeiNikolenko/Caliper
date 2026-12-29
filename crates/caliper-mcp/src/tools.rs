//! MCP tool and resource catalog definitions for Caliper.

use caliper_formats::FILE_ENTRYPOINT_EXTENSIONS;
use serde_json::{Value, json};

pub const SERVER_NAME: &str = "caliper";
pub(crate) const SERVER_TITLE: &str = "Caliper";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const WORKSPACE_URI: &str = "ui://caliper/workspace-v1.html";
pub(crate) const RESOURCE_MIME_TYPE: &str = "text/html;profile=mcp-app";
pub const MAX_STDIO_LINE_BYTES: usize = 16 << 20;

pub const SERVER_INSTRUCTIONS: &str = "Use Caliper for local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, and furniture models (.blend, .stl, .3mf, .amf, .gcode, .bgcode, .obj, .glb, .gltf, .vrm, .usdz, .usd, .usda, .usdc, .abc, .ply, .step, .stp, .iges, .igs, .brep, .3dm, .dxf, .dae, .kmz, .wrl, .x3d, .fbx, .3ds, .lwo, .off, .vtk, .vox, .pcd, .pts, .bvh, and Bazis-Mebelshchik .js/.bscript/.xml/.bxml/.csv). In Codex Desktop, prefer opening workspace files as native Codex system tabs via open_in_codex (one file per system tab, using Caliper file entrypoint with zero duplicate tab bars). Use caliper.open_viewer when programmatic observation/control/capture (caliper.observe_viewer, caliper.control_viewer), bundled examples, or side-by-side two-model comparison is needed. Binary geometry streams privately to the UI outside model context.";

#[must_use]
pub fn bundled_example_filename(name: &str) -> Option<&'static str> {
    match name {
        "calibration-cube" => Some("calibration-cube.stl"),
        "dovetail-assembly" => Some("dovetail-assembly.3mf"),
        _ => None,
    }
}

#[must_use]
pub fn resource_definitions() -> Value {
    json!([{
        "uri": WORKSPACE_URI,
        "name": "caliper-workspace",
        "title": "Caliper",
        "description": "Interactive local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, and Bazis furniture viewer workspace.",
        "mimeType": RESOURCE_MIME_TYPE,
    }])
}

#[must_use]
pub fn tool_definitions(icons: Option<&Value>) -> Value {
    let base_ann = json!({
        "destructiveHint": false,
        "openWorldHint": false,
        "readOnlyHint": false,
        "idempotentHint": false,
    });
    let read_ann = json!({
        "destructiveHint": false,
        "openWorldHint": false,
        "readOnlyHint": true,
        "idempotentHint": true,
    });

    let with_icons = |mut def: Value| -> Value {
        if let Some(ic) = icons
            && let Some(obj) = def.as_object_mut()
        {
            obj.insert("icons".to_owned(), ic.clone());
        }
        def
    };

    Value::Array(vec![
        with_icons(json!({
            "name": "caliper.open_viewer",
            "title": "Caliper",
            "description": "Open one or more local 3D, CAD, Blender, USD, 3D-printing, scan, voxel, or Bazis-Mebelshchik furniture files (.blend, .stl, .3mf, .amf, .gcode, .bgcode, .obj, .glb, .gltf, .vrm, .usdz, .usd, .usda, .usdc, .abc, .ply, .step, .stp, .iges, .igs, .brep, .3dm, .dxf, .dae, .kmz, .wrl, .x3d, .fbx, .3ds, .lwo, .off, .vtk, .vox, .pcd, .pts, .bvh, .js/.bscript, .xml/.bxml, .csv) or a bundled example (calibration-cube, dovetail-assembly) in the Caliper side pane inside Codex. Returns geometry metrics, manifold checks, 3D-print bed/material/layer/filament consumption metadata, and furniture materials/edge-banding/cutlist summaries while streaming binary meshes privately to the UI.",
            "annotations": base_ann,
            "_meta": {
                "ui": { "resourceUri": WORKSPACE_URI },
                "ui/resourceUri": WORKSPACE_URI,
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "file": { "type": "string", "minLength": 1, "description": "Absolute local path to a 3D file." },
                    "additionalFiles": { "type": "array", "maxItems": 15, "items": { "type": "string", "minLength": 1 }, "description": "Optional additional 3D files to open as sibling tabs." },
                    "example": { "type": "string", "enum": ["calibration-cube", "dovetail-assembly"], "description": "Bundled sample 3D model when no local file is provided." },
                    "displayMode": { "type": "string", "enum": ["inline", "fullscreen"], "description": "Defaults to fullscreen (side pane)." },
                    "openRequestId": { "type": "string", "description": "Optional UUID v4 for idempotent retries." },
                },
            },
        })),
        with_icons(json!({
            "name": "caliper.open_file",
            "title": "Caliper",
            "description": "Codex file viewer entrypoint for 3D models. Models should call caliper.open_viewer instead.",
            "annotations": base_ann,
            "_meta": {
                "ui": { "resourceUri": WORKSPACE_URI, "visibility": ["app"] },
                "ui/resourceUri": WORKSPACE_URI,
                "openai/ui": {
                    "entrypoints": [{
                        "type": "file",
                        "extensions": FILE_ENTRYPOINT_EXTENSIONS,
                    }],
                },
            },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "file": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string", "minLength": 1 },
                            "resourceUri": { "type": "string", "minLength": 1 },
                        },
                        "required": ["name", "resourceUri"],
                    },
                },
                "required": ["file"],
            },
        })),
        with_icons(json!({
            "name": "caliper.open_tab",
            "title": "3D Workspace",
            "description": "Codex thread tab entrypoint that opens an empty Caliper 3D workspace.",
            "annotations": base_ann,
            "_meta": {
                "ui": { "resourceUri": WORKSPACE_URI, "visibility": ["app"] },
                "ui/resourceUri": WORKSPACE_URI,
                "openai/ui": { "entrypoints": [{ "type": "thread" }] },
            },
            "inputSchema": { "type": "object", "properties": {} },
        })),
        with_icons(json!({
            "name": "caliper.open_app",
            "title": "Caliper",
            "description": "Codex sidebar app entrypoint that opens Caliper.",
            "annotations": base_ann,
            "_meta": {
                "ui": { "resourceUri": WORKSPACE_URI, "visibility": ["app"] },
                "ui/resourceUri": WORKSPACE_URI,
                "openai/ui": { "entrypoints": [{ "type": "global" }] },
            },
            "inputSchema": { "type": "object", "properties": {} },
        })),
        json!({
            "name": "caliper.observe_viewer",
            "title": "Observe Caliper Viewer",
            "description": "Read live mounted status, active tab, geometry counts, camera, clipping planes, shading mode, and measurements for a Caliper session.",
            "annotations": read_ann,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "minLength": 1 },
                },
                "required": ["sessionId"],
            },
        }),
        json!({
            "name": "caliper.control_viewer",
            "title": "Control Caliper Viewer",
            "description": "Control a mounted Caliper 3D workspace: open_files, replace_file, reload_file, activate_tab, close_tab, close_other_tabs, close_all_tabs, move_tab, set_display_mode, set_view_preset, set_camera, reset_camera, fit_view, set_projection, set_shading, set_overlays, set_section, set_explode, set_part_visibility, select_part, set_plate, set_view_mode, set_layer, set_gcode_options, or capture_scene (explicitly returns a PNG image to the conversation).",
            "annotations": base_ann,
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string", "minLength": 1 },
                    "waitMs": { "type": "integer", "minimum": 0, "maximum": 30000 },
                    "action": {
                        "type": "object",
                        "properties": {
                            "type": {
                                "type": "string",
                                "enum": [
                                    "open_files", "replace_file", "reload_file", "activate_tab", "close_tab",
                                    "close_other_tabs", "close_all_tabs", "move_tab", "set_display_mode",
                                    "set_view_preset", "set_camera", "reset_camera", "fit_view",
                                    "set_projection", "set_shading", "set_overlays", "set_section",
                                    "set_explode", "set_part_visibility", "select_part", "set_plate",
                                    "set_view_mode", "set_layer", "set_gcode_options", "capture_scene",
                                ],
                            },
                        },
                        "required": ["type"],
                        "additionalProperties": true,
                    },
                },
                "required": ["sessionId", "action"],
            },
        }),
        json!({
            "name": "caliper.viewer_exchange",
            "title": "Exchange Caliper State",
            "description": "Private app transport for chunked binary models, companion textures/materials, lazy WASM assets, hot reload, tab synchronization, heartbeats, action acknowledgements, and macOS file actions.",
            "annotations": base_ann,
            "_meta": { "ui": { "visibility": ["app"] } },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "token": { "type": "string" },
                    "presentationId": { "type": "string" },
                    "close": { "type": "boolean" },
                    "source": { "type": "boolean" },
                    "companion": { "type": "string" },
                    "asset": { "type": "string" },
                    "reload": { "type": "boolean" },
                    "documentId": { "type": "string" },
                    "offset": { "type": "integer", "minimum": 0 },
                    "chunkBytes": { "type": "integer", "minimum": 65536, "maximum": 1_048_576 },
                    "knownDocsVersion": { "type": "integer", "minimum": 0 },
                    "state": { "type": "object" },
                    "completed": { "type": "object" },
                    "tabSync": { "type": "object" },
                    "fileAction": { "type": "object" },
                },
                "required": ["sessionId", "token", "presentationId"],
            },
        }),
        json!({
            "name": "caliper.recent_files",
            "title": "Recent 3D Files",
            "description": "Private start-page transport returning recently opened local 3D models for an active Caliper session.",
            "annotations": read_ann,
            "_meta": { "ui": { "visibility": ["app"] } },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "token": { "type": "string" },
                    "presentationId": { "type": "string" },
                },
                "required": ["sessionId", "token", "presentationId"],
            },
        }),
        json!({
            "name": "caliper.open_recent",
            "title": "Open Recent or Example 3D File",
            "description": "Private start-page transport that authorizes and adds a recorded recent file or bundled example into the active session.",
            "annotations": base_ann,
            "_meta": { "ui": { "visibility": ["app"] } },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sessionId": { "type": "string" },
                    "token": { "type": "string" },
                    "presentationId": { "type": "string" },
                    "path": { "type": "string" },
                    "example": { "type": "string", "enum": ["calibration-cube", "dovetail-assembly"] },
                },
                "required": ["sessionId", "token", "presentationId"],
            },
        }),
    ])
}
