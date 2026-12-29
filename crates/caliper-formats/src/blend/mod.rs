//! Blender (.blend) inspector combining opt-in sandboxed CLI and native SDNA reader.

use crate::error::{FormatError, FormatResult};
pub mod glb_writer;
pub mod mesh;
pub mod sdna;

use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::AtomicBool;

use crate::blend::mesh::parse_blend_native_to_glb;
use crate::blender_cli::{BlenderCliError, convert_with_blender_cli, find_blender_cli};
use crate::sanitize::safe_inspect_io_error;
use crate::types::{CADMetadata, Summary};
use crate::usd_abc::inspect_glb_bytes;

pub fn inspect_blend(
    path: &Path,
    s: &mut Summary,
    cancel: Option<&AtomicBool>,
) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut probe = Vec::new();
    file.take(64 << 10)
        .read_to_end(&mut probe)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if probe.len() < 12 {
        return Err(FormatError::from(
            "invalid Blender (.blend) file header".to_owned(),
        ));
    }
    let is_zstd = probe[0] == 0x28 && probe[1] == 0xb5 && probe[2] == 0x2f && probe[3] == 0xfd;
    let is_gzip = probe[0] == 0x1f && probe[1] == 0x8b;
    if !is_zstd && !is_gzip && !probe.starts_with(b"BLENDER") {
        return Err(FormatError::from(
            "invalid Blender (.blend) file header".to_owned(),
        ));
    }

    let mut glb_bytes = Vec::new();
    let mut ver = String::new();
    let mut mode_label = "Blender Native SDNA";
    if find_blender_cli().is_some() {
        match convert_with_blender_cli(path, "blend", cancel) {
            Ok((cli_glb, cli_ver)) => {
                glb_bytes = cli_glb;
                ver = cli_ver;
                mode_label = "Blender CLI";
            }
            Err(BlenderCliError::Fatal(msg)) => return Err(FormatError::from(msg)),
            Err(BlenderCliError::Recoverable(_)) => {}
        }
    }
    if glb_bytes.is_empty() {
        let (nat_glb, nat_ver) = parse_blend_native_to_glb(path, cancel)?;
        glb_bytes = nat_glb;
        ver = nat_ver;
    }

    inspect_glb_bytes(&glb_bytes, s)?;
    let schema = if ver.is_empty() {
        mode_label.to_owned()
    } else {
        let suffix = mode_label.strip_prefix("Blender ").unwrap_or(mode_label);
        format!("Blender {ver} ({suffix})")
    };
    s.cad = Some(CADMetadata {
        schema,
        solid_count: s.parts.len(),
        provisional: false,
        ..CADMetadata::default()
    });
    "glb".clone_into(&mut s.stream_format);
    s.stream_bytes = glb_bytes;
    Ok(())
}
