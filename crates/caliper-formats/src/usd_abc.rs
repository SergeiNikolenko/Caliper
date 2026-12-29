//! USD (USDA/USDC/USDZ) and Alembic (.abc) inspectors with opt-in Blender CLI conversion.

use crate::error::{FormatError, FormatResult};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::AtomicBool;

use zip::ZipArchive;

use crate::blender_cli::{convert_with_blender_cli, find_blender_cli};
use crate::gltf::populate_gltf_metadata;
use crate::sanitize::safe_inspect_io_error;
use crate::threemf::{MAX_3MF_ENTRIES, MAX_DECOMPRESSED_3MF_BYTES, MAX_SINGLE_3MF_ENTRY_BYTES};
use crate::types::{CADMetadata, Summary};

pub fn inspect_glb_bytes(data: &[u8], s: &mut Summary) -> FormatResult<()> {
    if data.len() < 20 {
        return Err(FormatError::from("invalid GLB header".to_owned()));
    }
    if u32::from_le_bytes([data[0], data[1], data[2], data[3]]) != 0x4654_6C67 {
        return Err(FormatError::from("invalid GLB magic".to_owned()));
    }
    let chunk_len = u32::from_le_bytes([data[12], data[13], data[14], data[15]]) as usize;
    let chunk_type = u32::from_le_bytes([data[16], data[17], data[18], data[19]]);
    if chunk_type != 0x4E4F_534A
        || chunk_len > (32 << 20)
        || 20usize.saturating_add(chunk_len) > data.len()
    {
        return Err(FormatError::from("invalid GLB JSON chunk".to_owned()));
    }
    populate_gltf_metadata(&data[20..20 + chunk_len], None, s)
}

pub fn inspect_usd(path: &Path, s: &mut Summary, cancel: Option<&AtomicBool>) -> FormatResult<()> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map_or_default(|e| format!(".{}", e.to_ascii_lowercase()));
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut head = [0u8; 64];
    let n = file
        .read(&mut head)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let slice = &head[..n];

    let mut needs_crate_convert = false;
    match ext.as_str() {
        ".usda" => {
            if !slice.windows(5).any(|w| w == b"#usda") {
                return Err(FormatError::from("invalid USDA file header".to_owned()));
            }
        }
        ".usdc" => {
            if !slice.starts_with(b"PXR-USDC") {
                return Err(FormatError::from("invalid USDC binary header".to_owned()));
            }
            needs_crate_convert = true;
        }
        ".usd" => {
            if slice.starts_with(b"PXR-USDC") {
                needs_crate_convert = true;
            } else if !slice.windows(5).any(|w| w == b"#usda") {
                return Err(FormatError::from("invalid USD file header".to_owned()));
            }
        }
        ".usdz" => {
            file.seek(SeekFrom::Start(0))
                .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
            let mut archive = ZipArchive::new(file)
                .map_err(|_| FormatError::from("invalid USDZ archive".to_owned()))?;
            if archive.is_empty() {
                return Err(FormatError::from("invalid USDZ archive".to_owned()));
            }
            if archive.len() > MAX_3MF_ENTRIES {
                return Err(FormatError::from(format!(
                    "USDZ archive exceeds maximum entry count ({MAX_3MF_ENTRIES})"
                )));
            }
            let mut total_uncomp = 0u64;
            let mut found_usd = false;
            for i in 0..archive.len() {
                let mut entry = archive
                    .by_index(i)
                    .map_err(|_| FormatError::from("invalid USDZ archive".to_owned()))?;
                let name = entry.name().to_owned();
                if name.starts_with('/') || name.contains("..") {
                    return Err(FormatError::from("invalid USDZ archive".to_owned()));
                }
                let uncomp = entry.size();
                let comp = entry.compressed_size();
                if uncomp > MAX_SINGLE_3MF_ENTRY_BYTES || comp > MAX_SINGLE_3MF_ENTRY_BYTES {
                    return Err(FormatError::from(
                        "USDZ archive exceeds decompressed size budget".to_owned(),
                    ));
                }
                total_uncomp = total_uncomp.saturating_add(uncomp.max(comp));
                if total_uncomp > MAX_DECOMPRESSED_3MF_BYTES {
                    return Err(FormatError::from(
                        "USDZ archive exceeds decompressed size budget".to_owned(),
                    ));
                }
                let ext_eq = |want: &str| {
                    Path::new(&name)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case(want))
                };
                if ext_eq("usdc") {
                    found_usd = true;
                    needs_crate_convert = true;
                } else if ext_eq("usda") {
                    found_usd = true;
                } else if ext_eq("usd") {
                    found_usd = true;
                    let mut mag = [0u8; 8];
                    if entry.read_exact(&mut mag).is_ok() && &mag == b"PXR-USDC" {
                        needs_crate_convert = true;
                    }
                }
            }
            if !found_usd {
                return Err(FormatError::from(
                    "USDZ archive contains no USD scene".to_owned(),
                ));
            }
        }
        _ => {}
    }

    if needs_crate_convert {
        if find_blender_cli().is_none() {
            return Err(FormatError::from(
                "binary USD (.usdc/.usdz) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII .usda/.glb export",
            ));
        }
        let (glb_bytes, ver) = convert_with_blender_cli(path, "usd", cancel)
            .map_err(|e| FormatError::from(e.into_message()))?;
        inspect_glb_bytes(&glb_bytes, s)?;
        if s.parts.is_empty() && s.triangles == 0 && s.vertices == 0 {
            return Err(FormatError::from(
                "Blender conversion produced no geometry".to_owned(),
            ));
        }
        let schema = if ver.is_empty() {
            "USD (Crate)".to_owned()
        } else {
            format!("USD (Crate via Blender {ver})")
        };
        s.cad = Some(CADMetadata {
            schema,
            solid_count: s.parts.len(),
            ..CADMetadata::default()
        });
        "glb".clone_into(&mut s.stream_format);
        s.stream_bytes = glb_bytes;
        return Ok(());
    }

    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "USD (USDA)".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_abc(path: &Path, s: &mut Summary, cancel: Option<&AtomicBool>) -> FormatResult<()> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut head = [0u8; 16];
    let n = file
        .read(&mut head)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    drop(file);
    let slice = &head[..n];
    let is_ogawa = slice.starts_with(b"Ogawa");
    let is_hdf5 = slice.starts_with(&[0x89, b'H', b'D', b'F', b'\r', b'\n', 0x1a, b'\n']);
    if !is_ogawa && !is_hdf5 {
        return Err(FormatError::from(
            "invalid Alembic (.abc) header".to_owned(),
        ));
    }
    if find_blender_cli().is_none() {
        return Err(FormatError::from(
            "Alembic (.abc) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or .glb/.fbx export",
        ));
    }
    let (glb_bytes, ver) = convert_with_blender_cli(path, "abc", cancel)
        .map_err(|e| FormatError::from(e.into_message()))?;
    inspect_glb_bytes(&glb_bytes, s)?;
    if s.parts.is_empty() && s.triangles == 0 && s.vertices == 0 {
        return Err(FormatError::from(
            "Blender conversion produced no geometry".to_owned(),
        ));
    }
    let schema = if ver.is_empty() {
        "Alembic".to_owned()
    } else {
        format!("Alembic (via Blender {ver})")
    };
    s.cad = Some(CADMetadata {
        schema,
        solid_count: s.parts.len(),
        ..CADMetadata::default()
    });
    "glb".clone_into(&mut s.stream_format);
    s.stream_bytes = glb_bytes;
    Ok(())
}
