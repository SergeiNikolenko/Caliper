//! Caliper 3D, CAD, print, scan, voxel, and Bazis-Mebelshchik format inspectors.

#![forbid(unsafe_code)]

mod bazis;
mod bgcode;
mod blend;
mod blender_cli;
mod cad;
mod companions;
mod error;
mod exchange;
mod finite;
mod gcode;
mod gltf;
mod mesh;
mod obj;
mod ply;
mod sanitize;
mod stl;
mod threemf;
mod types;
mod usd_abc;

use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::sync::atomic::AtomicBool;

pub use companions::{MAX_COMPANION_FILE_BYTES, MAX_COMPANIONS_PER_DOC, MAX_TOTAL_COMPANION_BYTES};
pub use error::{FormatError, FormatResult};
pub use finite::ensure_finite_serialize;
pub use sanitize::sanitize_model_text;
pub use types::{
    CADMetadata, EdgeBandingSummary, FilamentInfo, FurnitureMetadata, FurniturePanelSummary,
    GcodeFeatureStat, HardwareSummary, ManifoldReport, MaterialSummary, PartSummary, PlateSummary,
    PrintMetadata, Summary, ThreeMFMetadata, VerifiedCompanion,
};

pub(crate) const MAX_INSPECT_FILE_BYTES: u64 = 64 << 20;

pub const FILE_ENTRYPOINT_EXTENSIONS: &[&str] = &[
    ".stl", ".3mf", ".obj", ".glb", ".gltf", ".ply", ".step", ".stp", ".iges", ".igs", ".gcode",
    ".gco", ".bgcode", ".amf", ".blend", ".usdz", ".usd", ".usda", ".usdc", ".abc", ".vrm",
    ".brep", ".brp", ".3dm", ".dxf", ".dae", ".kmz", ".wrl", ".x3d", ".fbx", ".3ds", ".lwo",
    ".off", ".vtk", ".vox", ".pcd", ".pts", ".bvh", ".bscript", ".bxml", ".b3d", ".fr3d", ".f3d",
];

pub const SUPPORTED_EXTENSIONS: &[&str] = &[
    ".stl", ".3mf", ".obj", ".glb", ".gltf", ".ply", ".step", ".stp", ".iges", ".igs", ".gcode",
    ".gco", ".g", ".bgcode", ".amf", ".blend", ".usdz", ".usd", ".usda", ".usdc", ".abc", ".vrm",
    ".brep", ".brp", ".3dm", ".dxf", ".dae", ".kmz", ".wrl", ".x3d", ".fbx", ".3ds", ".lwo",
    ".off", ".vtk", ".vox", ".pcd", ".pts", ".bvh", ".bscript", ".js", ".bxml", ".xml", ".csv",
    ".b3d", ".fr3d", ".f3d",
];

#[must_use]
pub fn lowercase_ext(path: &Path) -> String {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return String::new();
    };
    name.rfind('.')
        .map_or_else(String::new, |idx| name[idx..].to_lowercase())
}

#[must_use]
pub fn is_supported(path: impl AsRef<Path>) -> bool {
    let ext = lowercase_ext(path.as_ref());
    SUPPORTED_EXTENSIONS.contains(&ext.as_str())
}

#[must_use]
/// Returns the canonical Caliper format identifier for a file path.
///
/// ```
/// assert_eq!(caliper_formats::format_of("bracket.STL"), "stl");
/// assert_eq!(caliper_formats::format_of("plate.3mf"), "3mf");
/// assert!(!caliper_formats::is_supported("cloud.xyz"));
/// ```
pub fn format_of(path: impl AsRef<Path>) -> String {
    let ext = lowercase_ext(path.as_ref());
    let trimmed = ext.strip_prefix('.').unwrap_or(&ext);
    match trimmed {
        "stp" => "step".to_owned(),
        "igs" => "iges".to_owned(),
        "brp" => "brep".to_owned(),
        "gco" | "g" => "gcode".to_owned(),
        "bscript" | "js" => "bazis-script".to_owned(),
        "bxml" | "xml" => "bazis-xml".to_owned(),
        "csv" => "cutlist-csv".to_owned(),
        "b3d" | "fr3d" | "f3d" => "bazis-binary".to_owned(),
        other => other.to_owned(),
    }
}

pub fn inspect_file_with_cancel(
    path: impl AsRef<Path>,
    cancel: Option<&AtomicBool>,
) -> FormatResult<Summary> {
    let path_ref = path.as_ref();
    catch_unwind(AssertUnwindSafe(|| inspect_file_inner(path_ref, cancel)))
        .unwrap_or_else(|_| Err(FormatError::from("could not parse 3D file".to_owned())))
}

fn inspect_file_inner(path: &Path, cancel: Option<&AtomicBool>) -> FormatResult<Summary> {
    let meta = fs::metadata(path).map_err(|e| sanitize::safe_inspect_io_error(&e))?;
    if !meta.file_type().is_file() {
        return Err(FormatError::from("path is not a regular file".to_owned()));
    }
    if meta.len() > MAX_INSPECT_FILE_BYTES {
        return Err(FormatError::from(format!(
            "file exceeds {} MiB limit",
            MAX_INSPECT_FILE_BYTES >> 20
        )));
    }
    let format = format_of(path);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_owned();
    let mut s = Summary {
        format: format.clone(),
        file_name,
        byte_count: meta.len(),
        ..Summary::default()
    };
    let res = match format.as_str() {
        "stl" => stl::inspect_stl(path, &mut s),
        "3mf" => threemf::inspect_3mf(path, &mut s),
        "obj" => obj::inspect_obj(path, &mut s),
        "glb" | "vrm" => gltf::inspect_glb(path, &mut s),
        "gltf" => gltf::inspect_gltf(path, &mut s),
        "ply" => ply::inspect_ply(path, &mut s),
        "step" | "iges" => cad::inspect_cad_text(path, &mut s),
        "brep" => cad::inspect_brep(path, &mut s),
        "3dm" => cad::inspect_3dm(path, &mut s),
        "blend" => blend::inspect_blend(path, &mut s, cancel),
        "usd" | "usda" | "usdc" | "usdz" => usd_abc::inspect_usd(path, &mut s, cancel),
        "abc" => usd_abc::inspect_abc(path, &mut s, cancel),
        "amf" => exchange::inspect_amf(path, &mut s),
        "gcode" => gcode::inspect_gcode(path, &mut s),
        "bgcode" => bgcode::inspect_bgcode(path, &mut s),
        "off" => exchange::inspect_off(path, &mut s),
        "dxf" => cad::inspect_dxf(path, &mut s),
        "dae" => exchange::inspect_dae(path, &mut s),
        "kmz" => exchange::inspect_kmz(path, &mut s),
        "wrl" => exchange::inspect_wrl(path, &mut s),
        "x3d" => exchange::inspect_x3d(path, &mut s),
        "fbx" => exchange::inspect_fbx(path, &mut s),
        "3ds" => exchange::inspect_3ds(path, &mut s),
        "lwo" => exchange::inspect_lwo(path, &mut s),
        "vtk" => exchange::inspect_vtk(path, &mut s),
        "vox" => exchange::inspect_vox(path, &mut s),
        "pcd" => exchange::inspect_pcd(path, &mut s),
        "pts" => exchange::inspect_point_cloud_text(path, &mut s),
        "bvh" => exchange::inspect_bvh(path, &mut s),
        "bazis-script" => bazis::inspect_bazis_script(path, &mut s),
        "bazis-xml" => bazis::inspect_bazis_xml(path, &mut s),
        "cutlist-csv" => bazis::inspect_furniture_csv(path, &mut s),
        "bazis-binary" => exchange::inspect_bazis_binary(path),
        _ => {
            return Err(FormatError::from(format!(
                "unsupported 3D format: {format}"
            )));
        }
    };
    res?;
    finite::ensure_finite_serialize(&s)?;
    Ok(s)
}
