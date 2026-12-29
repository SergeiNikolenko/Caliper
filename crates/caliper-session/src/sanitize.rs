//! Public error and viewer state sanitization to prevent path, token, or URI leaks.

use std::sync::OnceLock;

use caliper_formats::sanitize_model_text;
use regex::Regex;
use serde_json::{Map, Value};

use crate::types::MAX_LIVE_STATE_BYTES;

struct LeakRegexes {
    leaks: Vec<Regex>,
    approved: Vec<Regex>,
}

fn leak_regexes() -> &'static LeakRegexes {
    static RE: OnceLock<LeakRegexes> = OnceLock::new();
    RE.get_or_init(|| {
        let compile_all = |pats: &[&str]| -> Vec<Regex> {
            pats.iter().filter_map(|p| Regex::new(p).ok()).collect()
        };
        let leak_pats = [
            r#"(?i)(?:^|[\s"'(:=,\[\{])(?:file|https?|ftp|sftp|ssh|ws|wss|smb|data|blob):"#,
            r"[A-Za-z]:[/\\]",
            r"\\\\",
            r#"(?:^|[\s"'(:=,\[\{])/[A-Za-z0-9._~-]"#,
            r#"(?:^|[\s"'(:=,\[\{])(?:\.\.?[/\\]|~[/\\])"#,
            r"[A-Za-z0-9._-]\\[A-Za-z0-9._-]",
            r"\b[0-9a-fA-F]{64}\b",
            r"(?i)^(?:open|stat|lstat|read|readlink|chdir|mkdir|remove|rename|chmod|symlink|link|evalsymlinks|fopen)\s+",
        ];
        LeakRegexes {
            leaks: compile_all(&leak_pats),
            approved: compile_all(&[
                r"^(?:operation failed|file not found|file permission denied|path is not a regular file|could not open file safely|could not resolve file path|could not resolve document directory|could not open document directory root|could not inspect file|could not inspect file identity|could not read file|file size changed during inspection|file path must be non-empty and at most 4096 characters|authorized file was replaced by a symlink|authorized file is no longer accessible|authorized file failed regular-file or size (?:check|validation)|authorized file changed on disk; reload to read the updated version|companion file is not authorized|companion file budget exceeded|companion file failed validation|companion file changed during inspection|companion file changed or exceeded size limit while reading|could not inspect companion file(?: identity)?|openRequestId is already bound to different files or options|openRequestId belongs to a closed viewer|empty workspace cannot include file paths|provide at least one file path or open an empty workspace|session not found(?: or closed)?|sessionId and token are required|sessionId is required|sessionId and action are required|sessionId, token, and presentationId are required|invalid session token|session is closed|stale or missing presentationId|documentId is required|document not found(?: in session(?: for reload)?)?|negative offset|offset past end of file|unknown asset|asset is not accessible|unknown resource URI|workspace bundle not found|closed tab is no longer available to reopen|action\.type is required|open_files requires non-empty paths array|replace_file requires documentId|viewer closed|invalid open_viewer arguments|invalid recent_files arguments|invalid open_recent arguments|provide exactly one of file or example|provide path or example|unknown example(?:; use calibration-cube or dovetail-assembly)?|file metadata is required|file is not in Caliper recent files|unsupported file action|file is unavailable|file path invalid|file is not authorized for this workspace|authorized path is not a regular file|Finder and Open With require macOS|reveal in Finder failed|open default application failed|open with application failed|application is not registered for this file|application discovery failed|invalid application discovery result|icon read failed|invalid application icon|could not locate Caliper assets directory)\.?$",
                r"^(?:file exceeds \d+ MiB(?: per-file)? limit|companion file exceeds \d+ MiB limit|at most \d+ files per workspace|workspace exceeds \d+ MiB total limit|unsupported 3D file extension: \.[A-Za-z0-9]{1,12}|unsupported 3D format: [a-z0-9-]{1,24}|unknown tool: [a-z0-9_.-]{1,64})$",
                r"^(?:model contains non-finite (?:vertex coordinates|geometry values)|STL (?:file is too short|contains no (?:valid )?triangles|triangle count(?: \d+)? exceeds limit \d+)|ASCII STL contains invalid or non-finite vertex coordinates|invalid(?: or non-finite)? 3MF transform matrix|3MF archive (?:is empty|does not contain a \.model file|exceeds (?:decompressed size budget|maximum entry count \(\d+\)|expanded instance budget \(\d+\)|expanded triangle budget \(\d+\)))|invalid 3MF archive|3MF component nesting exceeds maximum depth \(\d+\)|3MF component cycle detected|OBJ contains invalid or non-finite vertex coordinates|glTF (?:node contains non-finite transform|accessor contains non-finite bounds|node hierarchy cycle detected|scene exceeds node visit budget|node matrix contains non-finite values)|invalid glTF JSON|GLB (?:header|JSON chunk header) truncated|invalid GLB (?:magic header|JSON chunk)|invalid PLY (?:header|element count)|unterminated PLY header|PLY (?:header missing format declaration|vertex element missing x/y/z properties|vertex line has fewer columns than declared|contains invalid or non-finite vertex coordinates)|invalid IGES (?:record length \(expected 80-column records\)|section marker|record sequence number|file: missing required Start/Global/Terminate sections)|missing IGES record sequence number|STEP file exceeds inspection size limit|file does not contain ISO-10303-21 STEP header|file does not contain valid G-code commands|G-code contains no printable extrusion moves|DXF file contains no (?:drawable|supported geometric) entities|invalid COLLADA \(\.dae\) file header|invalid VRML \(\.wrl\) header: expected #VRML V2\.0|invalid FBX header)\.?$",
                r"^(?:(?:cutlist CSV|CSV|Bazis (?:script|XML|panel)|furniture model|panel (?:name|block name|material name|edge banding|note)|project name|script|XML(?: file)?|Cutlist (?:CSV|panel)|Panel (?:name|block name|material name|edge banding|note)|Project name|Furniture model) [A-Za-z0-9 ,.;:()/_+-]{1,160}|Disallowed Bazis property write: [A-Za-z0-9_$]{1,64}|Bazis-Mebelshchik binary archive \(\.b3d/\.fr3d/\.f3d\) is encrypted\.[A-Za-z0-9 ,./()+\-]{1,180})\.?$",
                r"^(?:invalid (?:Blender \(\.blend\) file header|zstd-compressed Blender \(\.blend\) file|gzip-compressed Blender \(\.blend\) file|USDA file header|USDC binary header|USD file header|USDZ archive|Alembic \(\.abc\) header|OpenCASCADE B-Rep \(\.brep\) header|Rhino 3DM \(\.3dm\) header|AMF (?:archive|XML|header)|Binary G-code \(\.bgcode\) header|OFF (?:file header|element counts|vertex line)|3DS header|LightWave \(\.lwo\) header|KMZ archive|X3D (?:XML|header)|VTK header|MagicaVoxel \(\.vox\) header|PCD header|BVH motion capture header|DNA1 (?:section|struct table|struct type|struct layout|field))|DNA1 table exceeds limit|unterminated DNA1 string|corrupt (?:zstd-compressed Blender \(\.blend\) file|gzip-compressed Blender \(\.blend\) file|Blender \(\.blend\) block length|compressed Binary G-code block|Binary G-code (?:CRC32 checksum|block size|payload)|heatshrink backreference)|Blender \(\.blend\) (?:file exceeds decompressed size budget|file missing (?:SDNA schema|DNA1 block)|geometry exceeds (?:triangle|vertex|safety) budget|parsing timed out|file contains no mesh geometry)|Blender (?:conversion (?:timed out|failed|produced no geometry|produced invalid GLB)|sandbox is unavailable on macOS)|binary USD \(\.usdc/\.usdz\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII \.usda/\.glb export|Alembic \(\.abc\) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or \.glb/\.fbx export|USDZ archive (?:exceeds (?:maximum entry count \(\d+\)|decompressed size budget)|contains no USD scene)|AMF (?:archive (?:exceeds (?:entry limit|decompressed size budget)|contains no XML payload)|geometry exceeds triangle budget|file contains no triangles)|unsupported Binary G-code (?:\(\.bgcode\) version|compression|encoding|checksum)|truncated (?:Binary G-code (?:block|block parameters|payload)|OFF vertex section|DNA1 block)|unknown Binary G-code block type|Binary G-code (?:exceeds decoded size budget|contains no printable extrusion moves)|OFF (?:file missing vertex/face counts|geometry exceeds triangle budget)|KMZ archive (?:exceeds (?:maximum entry count \(\d+\)|decompressed size budget)|contains no COLLADA model)|point cloud (?:contains invalid coordinates|exceeds vertex budget|contains no valid points))\.?$",
                r"^(?:No loaded model|No G-code toolpath (?:available for this model|loaded for active document)|No sliced G-code available for plate \d+|G-code layer request was (?:superseded|cancelled)|Active document is not loaded and rendered yet|Blocked unauthorized (?:or unresolved external resource|glTF (?:buffer|image) reference)|Embedded G-code entry not found|CAD WASM asset transport is unavailable|No tessellatable solid bodies found in CAD file|Model load aborted|[Oo]peration (?:failed|cancelled|timed out)|Tab synchronization failed|Closed tab is no longer available|Reload (?:failed|did not return updated document)|Document (?:exceeds 64 MiB limit|integrity verification failed)|Invalid or oversized document length|Workspace closed|MCP host is not connected|No active Caliper session|Session is not initialized|Could not (?:parse embedded G-code|parse 3D file|encode PNG image)|open_files did not provide documents|move_tab requires valid tabId and integer toIndex|mode must be inline or fullscreen|projection must be perspective or orthographic|set_camera requires finite 3-element position and target arrays|amount must be a finite number|Part not found: [A-Za-z0-9_.-]{1,64}|Plate not found: \d+|Tab not found: [A-Za-z0-9_.-]{1,64}|Unknown target documentId: [A-Za-z0-9_.-]{1,64}|Invalid view preset: [A-Za-z0-9_-]{1,32}|Invalid shading mode: [A-Za-z0-9_-]{1,32}|Unsupported action: [A-Za-z0-9_-]{1,48}|Unsupported 3D format: [A-Za-z0-9_-]{1,24}|Input exceeds safety limits|Permission denied|File not found|Path is not a regular file)\.?$",
            ]),
        }
    })
}

fn contains_sensitive_leak(msg: &str) -> bool {
    if msg.contains(['\r', '\n', '\0']) {
        return true;
    }
    leak_regexes().leaks.iter().any(|re| re.is_match(msg))
}

fn is_approved_public_error(msg: &str) -> bool {
    leak_regexes().approved.iter().any(|re| re.is_match(msg))
}

fn classify_fallback_public_error(msg: &str) -> &'static str {
    let low = msg.to_ascii_lowercase();
    if low.contains("not authorized") || low.contains("unauthorized") || low.contains("blocked") {
        "unauthorized resource access"
    } else if low.contains("no such file")
        || low.contains("enoent")
        || low.contains("file not found")
    {
        "file not found"
    } else if low.contains("permission denied") || low.contains("eacces") || low.contains("eperm") {
        "file permission denied"
    } else if low.contains("is a directory")
        || low.contains("eisdir")
        || low.contains("not a regular file")
    {
        "path is not a regular file"
    } else if low.contains("exceed")
        || low.contains("budget")
        || low.contains("too large")
        || low.contains("limit")
    {
        "input exceeds safety limits"
    } else if low.contains("timed out") || low.contains("timeout") {
        "operation timed out"
    } else if low.contains("cancel") || low.contains("abort") {
        "operation cancelled"
    } else if low.contains("invalid")
        || low.contains("corrupt")
        || low.contains("malformed")
        || low.contains("truncat")
        || low.contains("parse")
        || low.contains("syntax")
        || low.contains("unsupported")
    {
        "could not parse 3D file"
    } else {
        "operation failed"
    }
}

/// Sanitizes an error message before returning it over MCP to a model/client.
#[must_use]
/// Sanitizes an internal error message for external MCP clients, redacting local paths and OS internals.
///
/// ```
/// let msg = caliper_session::sanitize_public_error("open /Users/alice/secret.stl: permission denied");
/// assert!(!msg.contains("/Users/alice"));
/// ```
pub fn sanitize_public_error(msg: &str) -> String {
    let trimmed = msg.trim();
    if trimmed.is_empty() {
        return "operation failed".to_owned();
    }
    if trimmed.len() <= 512
        && !contains_sensitive_leak(trimmed)
        && is_approved_public_error(trimmed)
    {
        return trimmed.to_owned();
    }
    classify_fallback_public_error(trimmed).to_owned()
}

/// Normalizes display mode to inline, fullscreen, or empty string.
#[must_use]
pub(crate) fn sanitize_display_mode(raw: &str) -> &'static str {
    match sanitize_model_text(raw, 32).to_ascii_lowercase().as_str() {
        "inline" => "inline",
        "fullscreen" => "fullscreen",
        _ => "",
    }
}

fn is_private_state_key(raw_key: &str) -> bool {
    let norm: String = raw_key
        .trim()
        .to_ascii_lowercase()
        .chars()
        .filter(|ch| !matches!(ch, '_' | '-' | ' '))
        .collect();
    matches!(
        norm.as_str(),
        "path"
            | "filepath"
            | "localpath"
            | "sourcepath"
            | "abspath"
            | "fullpath"
            | "dir"
            | "directory"
            | "rootdir"
            | "url"
            | "uri"
            | "href"
            | "sha256"
            | "streamsha256"
            | "streambytecount"
            | "streamformat"
            | "companions"
            | "verifiedcompanions"
            | "token"
            | "sessiontoken"
            | "viewertoken"
            | "presentationid"
            | "auth"
            | "authorization"
            | "cookie"
            | "secret"
    )
}

fn scrub_state_value(val: &Value, depth: usize) -> Value {
    const MAX_STATE_DEPTH: usize = 8;
    const MAX_MAP_ENTRIES: usize = 64;
    const MAX_SLICE_ITEMS: usize = 256;
    const MAX_STRING_RUNES: usize = 256;

    if depth > MAX_STATE_DEPTH {
        return Value::Null;
    }
    match val {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut clean = Map::with_capacity(keys.len().min(MAX_MAP_ENTRIES));
            for k in keys {
                if clean.len() >= MAX_MAP_ENTRIES {
                    break;
                }
                let clean_key = sanitize_model_text(k, 64);
                if clean_key.is_empty() || is_private_state_key(&clean_key) {
                    continue;
                }
                let item = &map[k];
                let lk = clean_key.to_ascii_lowercase();
                if (lk == "error" || lk == "lasterror")
                    && let Some(s) = item.as_str()
                {
                    clean.insert(clean_key, Value::String(sanitize_public_error(s)));
                    continue;
                }
                if lk == "displaymode" {
                    if let Some(s) = item.as_str() {
                        let clean_dm = sanitize_display_mode(s);
                        if !clean_dm.is_empty() {
                            clean.insert(clean_key, Value::String(clean_dm.to_owned()));
                        }
                    }
                    continue;
                }
                if lk == "ready" && depth == 0 {
                    if let Some(b) = item.as_bool() {
                        clean.insert(clean_key, Value::Bool(b));
                    }
                    continue;
                }
                clean.insert(clean_key, scrub_state_value(item, depth + 1));
            }
            Value::Object(clean)
        }
        Value::Array(arr) => {
            let limit = arr.len().min(MAX_SLICE_ITEMS);
            let mut out = Vec::with_capacity(limit);
            for item in &arr[..limit] {
                out.push(scrub_state_value(item, depth + 1));
            }
            Value::Array(out)
        }
        Value::String(s) => Value::String(sanitize_model_text(s, MAX_STRING_RUNES)),
        other => other.clone(),
    }
}

/// Sanitizes live viewer state for public observation responses.
#[must_use]
pub fn sanitize_public_state(input: &Map<String, Value>) -> Map<String, Value> {
    let cleaned = match scrub_state_value(&Value::Object(input.clone()), 0) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let encoded_ok =
        serde_json::to_vec(&cleaned).is_ok_and(|bytes| bytes.len() <= MAX_LIVE_STATE_BYTES);
    if !encoded_ok {
        let mut fallback = Map::new();
        fallback.insert("truncated".to_owned(), Value::Bool(true));
        if let Some(ready) = cleaned.get("ready").and_then(Value::as_bool) {
            fallback.insert("ready".to_owned(), Value::Bool(ready));
        }
        if let Some(dm) = cleaned.get("displayMode").and_then(Value::as_str) {
            let clean_dm = sanitize_display_mode(dm);
            if !clean_dm.is_empty() {
                fallback.insert("displayMode".to_owned(), Value::String(clean_dm.to_owned()));
            }
        }
        return fallback;
    }
    cleaned
}
