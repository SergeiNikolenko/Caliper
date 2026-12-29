//! Wire-compatible 3D model inspection summary types and public projection.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::sanitize::{MAX_PUBLIC_LABEL_RUNES, sanitize_model_text};

pub const MAX_PUBLIC_PARTS: usize = 256;
pub const MAX_PUBLIC_MATERIALS: usize = 64;
pub const MAX_PUBLIC_LIST_ENTRIES: usize = 64;
pub const MAX_PUBLIC_FILAMENTS: usize = 32;

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_false(v: &bool) -> bool {
    !*v
}

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_zero_i32(v: &i32) -> bool {
    *v == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)]
pub(crate) fn is_zero_f64(v: &f64) -> bool {
    *v == 0.0
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ManifoldReport {
    pub status: String,
    pub checked: bool,
    pub watertight: Option<bool>,
    #[serde(rename = "openEdges")]
    pub open_edges: Option<usize>,
    #[serde(rename = "nonManifoldEdges")]
    pub non_manifold_edges: Option<usize>,
    #[serde(rename = "invertedWinding")]
    pub inverted_winding: Option<bool>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reason: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PartSummary {
    pub id: String,
    pub name: String,
    pub triangles: usize,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub extruder: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    #[serde(rename = "plateId", default, skip_serializing_if = "is_zero_i32")]
    pub plate_id: i32,
    #[serde(
        rename = "dimensionsMm",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub dimensions: Option<[f64; 3]>,
    #[serde(rename = "volumeCm3", default, skip_serializing_if = "Option::is_none")]
    pub volume_cm3: Option<f64>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FilamentInfo {
    pub id: i32,
    #[serde(rename = "type")]
    pub filament_type: String,
    pub color: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub vendor: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile: String,
    #[serde(rename = "densityGcm3", default, skip_serializing_if = "is_zero_f64")]
    pub density_gcm3: f64,
    #[serde(rename = "costPerKg", default, skip_serializing_if = "is_zero_f64")]
    pub cost_per_kg: f64,
    #[serde(rename = "usedGrams", default, skip_serializing_if = "is_zero_f64")]
    pub used_g: f64,
    #[serde(rename = "usedMeters", default, skip_serializing_if = "is_zero_f64")]
    pub used_m: f64,
    #[serde(rename = "usedCm3", default, skip_serializing_if = "is_zero_f64")]
    pub used_cm3: f64,
    #[serde(rename = "estimatedCost", default, skip_serializing_if = "is_zero_f64")]
    pub estimated_cost: f64,
    #[serde(rename = "nozzleTempC", default, skip_serializing_if = "is_zero_f64")]
    pub nozzle_temp_c: f64,
    #[serde(rename = "bedTempC", default, skip_serializing_if = "is_zero_f64")]
    pub bed_temp_c: f64,
}

impl FilamentInfo {
    fn sanitized(&self) -> Self {
        let mut out = self.clone();
        out.filament_type = sanitize_model_text(&out.filament_type, 64);
        out.color = sanitize_model_text(&out.color, 32);
        out.vendor = sanitize_model_text(&out.vendor, 64);
        out.profile = sanitize_model_text(&out.profile, MAX_PUBLIC_LABEL_RUNES);
        out
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PlateSummary {
    pub id: i32,
    pub name: String,
    #[serde(rename = "objectIds", default)]
    pub object_ids: Vec<String>,
    #[serde(rename = "partIds", default, skip_serializing_if = "Vec::is_empty")]
    pub part_ids: Vec<String>,
    #[serde(
        rename = "printerModel",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub printer_model: String,
    #[serde(
        rename = "printerModelId",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub printer_model_id: String,
    #[serde(rename = "bedType", default, skip_serializing_if = "String::is_empty")]
    pub bed_type: String,
    #[serde(rename = "bedSizeMm", default, skip_serializing_if = "Option::is_none")]
    pub bed_size_mm: Option<[f64; 3]>,
    #[serde(
        rename = "nozzleDiameterMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub nozzle_diameter_mm: f64,
    #[serde(
        rename = "estimatedTimeSec",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub estimated_time_sec: i32,
    #[serde(
        rename = "estimatedWeightG",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub estimated_weight_g: f64,
    #[serde(
        rename = "totalFilamentMeters",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_m: f64,
    #[serde(
        rename = "totalFilamentCm3",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_cm3: f64,
    #[serde(rename = "layerCount", default, skip_serializing_if = "is_zero_i32")]
    pub layer_count: i32,
    #[serde(rename = "layerHeightMm", default, skip_serializing_if = "is_zero_f64")]
    pub layer_height_mm: f64,
    #[serde(rename = "supportUsed", default, skip_serializing_if = "is_false")]
    pub support_used: bool,
    #[serde(rename = "hasGcode", default, skip_serializing_if = "is_false")]
    pub has_gcode: bool,
    #[serde(
        rename = "gcodeEntry",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub gcode_entry: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub filaments: Vec<FilamentInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreeMFMetadata {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub application: String,
    #[serde(
        rename = "printerModel",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub printer_model: String,
    #[serde(
        rename = "printerModelId",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub printer_model_id: String,
    #[serde(
        rename = "printProfile",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub print_profile: String,
    #[serde(rename = "bedType", default, skip_serializing_if = "String::is_empty")]
    pub bed_type: String,
    #[serde(rename = "bedSizeMm", default, skip_serializing_if = "Option::is_none")]
    pub bed_size_mm: Option<[f64; 3]>,
    #[serde(
        rename = "nozzleDiameterMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub nozzle_diameter_mm: f64,
    #[serde(rename = "nozzleTempC", default, skip_serializing_if = "is_zero_f64")]
    pub nozzle_temp_c: f64,
    #[serde(
        rename = "nozzleTempInitialC",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub nozzle_temp_initial_c: f64,
    #[serde(rename = "bedTempC", default, skip_serializing_if = "is_zero_f64")]
    pub bed_temp_c: f64,
    #[serde(
        rename = "bedTempInitialC",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub bed_temp_initial_c: f64,
    #[serde(
        rename = "estimatedTimeSec",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub estimated_time_sec: i32,
    #[serde(
        rename = "estimatedWeightG",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub estimated_weight_g: f64,
    #[serde(
        rename = "totalFilamentMeters",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_m: f64,
    #[serde(
        rename = "totalFilamentCm3",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_cm3: f64,
    #[serde(rename = "estimatedCost", default, skip_serializing_if = "is_zero_f64")]
    pub estimated_cost: f64,
    #[serde(rename = "layerCount", default, skip_serializing_if = "is_zero_i32")]
    pub layer_count: i32,
    #[serde(rename = "layerHeightMm", default, skip_serializing_if = "is_zero_f64")]
    pub layer_height_mm: f64,
    #[serde(
        rename = "firstLayerHeightMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub first_layer_height_mm: f64,
    #[serde(
        rename = "infillDensity",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub infill_density: String,
    #[serde(
        rename = "infillPattern",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub infill_pattern: String,
    #[serde(rename = "wallLoops", default, skip_serializing_if = "is_zero_i32")]
    pub wall_loops: i32,
    #[serde(
        rename = "topShellLayers",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub top_shell_layers: i32,
    #[serde(
        rename = "bottomShellLayers",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub bottom_shell_layers: i32,
    #[serde(rename = "supportEnabled", default, skip_serializing_if = "is_false")]
    pub support_enabled: bool,
    #[serde(
        rename = "supportType",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub support_type: String,
    #[serde(rename = "brimType", default, skip_serializing_if = "String::is_empty")]
    pub brim_type: String,
    #[serde(rename = "brimWidthMm", default, skip_serializing_if = "is_zero_f64")]
    pub brim_width_mm: f64,
    #[serde(rename = "hasGcode", default, skip_serializing_if = "is_false")]
    pub has_gcode: bool,
    #[serde(
        rename = "gcodeEntries",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub gcode_entries: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plates: Vec<PlateSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub filaments: Vec<FilamentInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GcodeFeatureStat {
    pub name: String,
    pub segments: usize,
    #[serde(rename = "extrusionMm", default, skip_serializing_if = "is_zero_f64")]
    pub extrusion_mm: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct PrintMetadata {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub slicer: String,
    #[serde(
        rename = "printerModel",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub printer_model: String,
    #[serde(rename = "bedType", default, skip_serializing_if = "String::is_empty")]
    pub bed_type: String,
    #[serde(rename = "bedSizeMm", default, skip_serializing_if = "Option::is_none")]
    pub bed_size_mm: Option<[f64; 3]>,
    #[serde(
        rename = "nozzleDiameterMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub nozzle_diameter_mm: f64,
    #[serde(rename = "nozzleTempC", default, skip_serializing_if = "is_zero_f64")]
    pub nozzle_temp_c: f64,
    #[serde(
        rename = "nozzleTempInitialC",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub nozzle_temp_initial_c: f64,
    #[serde(rename = "bedTempC", default, skip_serializing_if = "is_zero_f64")]
    pub bed_temp_c: f64,
    #[serde(
        rename = "bedTempInitialC",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub bed_temp_initial_c: f64,
    #[serde(rename = "layerCount", default, skip_serializing_if = "is_zero_i32")]
    pub layer_count: i32,
    #[serde(rename = "layerHeightMm", default, skip_serializing_if = "is_zero_f64")]
    pub layer_height_mm: f64,
    #[serde(
        rename = "firstLayerHeightMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub first_layer_height_mm: f64,
    #[serde(
        rename = "infillDensity",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub infill_density: String,
    #[serde(
        rename = "infillPattern",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub infill_pattern: String,
    #[serde(rename = "wallLoops", default, skip_serializing_if = "is_zero_i32")]
    pub wall_loops: i32,
    #[serde(
        rename = "topShellLayers",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub top_shell_layers: i32,
    #[serde(
        rename = "bottomShellLayers",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub bottom_shell_layers: i32,
    #[serde(rename = "supportEnabled", default, skip_serializing_if = "is_false")]
    pub support_enabled: bool,
    #[serde(
        rename = "supportType",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub support_type: String,
    #[serde(rename = "brimType", default, skip_serializing_if = "String::is_empty")]
    pub brim_type: String,
    #[serde(rename = "brimWidthMm", default, skip_serializing_if = "is_zero_f64")]
    pub brim_width_mm: f64,
    #[serde(
        rename = "estimatedTimeSec",
        default,
        skip_serializing_if = "is_zero_i32"
    )]
    pub estimated_time_sec: i32,
    #[serde(
        rename = "estimatedWeightG",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub estimated_weight_g: f64,
    #[serde(
        rename = "totalFilamentMeters",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_m: f64,
    #[serde(
        rename = "totalFilamentCm3",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_filament_cm3: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub filaments: Vec<FilamentInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<GcodeFeatureStat>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MaterialSummary {
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    #[serde(rename = "partCount", default, skip_serializing_if = "is_zero_usize")]
    pub part_count: usize,
    #[serde(rename = "areaM2", default, skip_serializing_if = "is_zero_f64")]
    pub area_m2: f64,
    #[serde(rename = "thicknessMm", default, skip_serializing_if = "is_zero_f64")]
    pub thickness_mm: f64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub textured: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CADMetadata {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schema: String,
    #[serde(
        rename = "productNames",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub product_names: Vec<String>,
    #[serde(rename = "solidCount", default, skip_serializing_if = "is_zero_usize")]
    pub solid_count: usize,
    #[serde(default, skip_serializing_if = "is_false")]
    pub provisional: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FurniturePanelSummary {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub block: String,
    pub orientation: String,
    #[serde(rename = "minMm")]
    pub min_mm: [f64; 3],
    #[serde(rename = "maxMm")]
    pub max_mm: [f64; 3],
    #[serde(rename = "lengthMm")]
    pub length_mm: f64,
    #[serde(rename = "widthMm")]
    pub width_mm: f64,
    #[serde(rename = "thicknessMm")]
    pub thickness_mm: f64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub material: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub color: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub grain: String,
    #[serde(
        rename = "edgeBanding",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub edge_banding: String,
    #[serde(rename = "edgeSides", default, skip_serializing_if = "is_zero_i32")]
    pub edge_sides: i32,
    #[serde(rename = "edgeLengthM", default, skip_serializing_if = "is_zero_f64")]
    pub edge_length_m: f64,
    #[serde(rename = "areaM2")]
    pub area_m2: f64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EdgeBandingSummary {
    pub spec: String,
    #[serde(rename = "totalMeters")]
    pub total_meters: f64,
    #[serde(rename = "panelCount")]
    pub panel_count: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct HardwareSummary {
    pub name: String,
    pub count: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FurnitureMetadata {
    pub source: String,
    #[serde(
        rename = "projectName",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub project_name: String,
    #[serde(
        rename = "defaultThicknessMm",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub default_thickness_mm: f64,
    #[serde(rename = "panelCount")]
    pub panel_count: usize,
    #[serde(rename = "totalAreaM2")]
    pub total_area_m2: f64,
    #[serde(
        rename = "estimatedSheets",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub estimated_sheets: f64,
    #[serde(
        rename = "sheetFormatMm",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub sheet_format_mm: String,
    #[serde(
        rename = "totalEdgeBandingM",
        default,
        skip_serializing_if = "is_zero_f64"
    )]
    pub total_edge_banding_m: f64,
    #[serde(
        rename = "companionCutlist",
        default,
        skip_serializing_if = "String::is_empty"
    )]
    pub companion_cutlist: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocks: Vec<String>,
    #[serde(
        rename = "edgeBandings",
        default,
        skip_serializing_if = "Vec::is_empty"
    )]
    pub edge_bandings: Vec<EdgeBandingSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hardware: Vec<HardwareSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub panels: Vec<FurniturePanelSummary>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VerifiedCompanion {
    pub rel_path: String,
    pub abs_path: String,
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mod_time_ns: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Summary {
    pub format: String,
    #[serde(rename = "fileName")]
    pub file_name: String,
    #[serde(rename = "byteCount")]
    pub byte_count: u64,
    pub triangles: usize,
    pub vertices: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox: Option<[f64; 6]>,
    #[serde(
        rename = "dimensionsMm",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub dimensions_mm: Option<[f64; 3]>,
    #[serde(rename = "volumeCm3", default, skip_serializing_if = "Option::is_none")]
    pub volume_cm3: Option<f64>,
    #[serde(
        rename = "surfaceAreaCm2",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub surface_area_cm2: Option<f64>,
    #[serde(
        rename = "estimatedMassG",
        default,
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub estimated_mass_g: BTreeMap<String, f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifold: Option<ManifoldReport>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<PartSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub materials: Vec<MaterialSummary>,
    #[serde(rename = "threeMf", default, skip_serializing_if = "Option::is_none")]
    pub three_mf: Option<ThreeMFMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub print: Option<PrintMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub furniture: Option<FurnitureMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cad: Option<CADMetadata>,
    #[serde(skip)]
    pub companions: Vec<String>,
    #[serde(skip)]
    pub verified_companions: Vec<VerifiedCompanion>,
    #[serde(skip)]
    pub stream_format: String,
    #[serde(skip)]
    pub stream_bytes: Vec<u8>,
    #[serde(rename = "pointCloud", default, skip_serializing_if = "is_false")]
    pub point_cloud: bool,
    #[serde(rename = "hasVertexColors", default, skip_serializing_if = "is_false")]
    pub has_vertex_colors: bool,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub animations: usize,
    #[serde(default, skip_serializing_if = "is_false")]
    pub provisional: bool,
}

impl Summary {
    #[must_use]
    pub fn to_public(&self) -> Self {
        let mut pub_sum = Self {
            format: self.format.clone(),
            file_name: sanitize_model_text(&self.file_name, MAX_PUBLIC_LABEL_RUNES),
            byte_count: self.byte_count,
            triangles: self.triangles,
            vertices: self.vertices,
            bbox: self.bbox,
            dimensions_mm: self.dimensions_mm,
            volume_cm3: self.volume_cm3,
            surface_area_cm2: self.surface_area_cm2,
            estimated_mass_g: self.estimated_mass_g.clone(),
            manifold: self.manifold.clone(),
            point_cloud: self.point_cloud,
            has_vertex_colors: self.has_vertex_colors,
            animations: self.animations,
            provisional: self.provisional,
            ..Self::default()
        };
        if !self.parts.is_empty() {
            pub_sum.parts = self
                .parts
                .iter()
                .take(MAX_PUBLIC_PARTS)
                .map(|p| {
                    let mut cp = p.clone();
                    cp.id = sanitize_model_text(&cp.id, 64);
                    cp.name = sanitize_model_text(&cp.name, MAX_PUBLIC_LABEL_RUNES);
                    cp.color = sanitize_model_text(&cp.color, 32);
                    cp
                })
                .collect();
        }
        if !self.materials.is_empty() {
            pub_sum.materials = self
                .materials
                .iter()
                .take(MAX_PUBLIC_MATERIALS)
                .map(|m| {
                    let mut cm = m.clone();
                    cm.name = sanitize_model_text(&cm.name, MAX_PUBLIC_LABEL_RUNES);
                    cm.color = sanitize_model_text(&cm.color, 32);
                    cm
                })
                .collect();
        }
        if let Some(tm) = &self.three_mf {
            let mut ctm = tm.clone();
            ctm.application = sanitize_model_text(&ctm.application, MAX_PUBLIC_LABEL_RUNES);
            ctm.printer_model = sanitize_model_text(&ctm.printer_model, MAX_PUBLIC_LABEL_RUNES);
            ctm.printer_model_id = sanitize_model_text(&ctm.printer_model_id, 64);
            ctm.print_profile = sanitize_model_text(&ctm.print_profile, MAX_PUBLIC_LABEL_RUNES);
            ctm.bed_type = sanitize_model_text(&ctm.bed_type, MAX_PUBLIC_LABEL_RUNES);
            ctm.infill_density = sanitize_model_text(&ctm.infill_density, 32);
            ctm.infill_pattern = sanitize_model_text(&ctm.infill_pattern, 64);
            ctm.support_type = sanitize_model_text(&ctm.support_type, 64);
            ctm.brim_type = sanitize_model_text(&ctm.brim_type, 64);
            ctm.gcode_entries = ctm
                .gcode_entries
                .iter()
                .take(MAX_PUBLIC_LIST_ENTRIES)
                .map(|g| sanitize_model_text(g, MAX_PUBLIC_LABEL_RUNES))
                .collect();
            ctm.plates = ctm
                .plates
                .iter()
                .take(MAX_PUBLIC_LIST_ENTRIES)
                .map(|pl| {
                    let mut cpl = pl.clone();
                    cpl.name = sanitize_model_text(&cpl.name, MAX_PUBLIC_LABEL_RUNES);
                    cpl.printer_model =
                        sanitize_model_text(&cpl.printer_model, MAX_PUBLIC_LABEL_RUNES);
                    cpl.printer_model_id = sanitize_model_text(&cpl.printer_model_id, 64);
                    cpl.bed_type = sanitize_model_text(&cpl.bed_type, MAX_PUBLIC_LABEL_RUNES);
                    cpl.gcode_entry = sanitize_model_text(&cpl.gcode_entry, MAX_PUBLIC_LABEL_RUNES);
                    cpl.object_ids = cpl
                        .object_ids
                        .iter()
                        .map(|s| sanitize_model_text(s, 64))
                        .collect();
                    cpl.part_ids = cpl
                        .part_ids
                        .iter()
                        .map(|s| sanitize_model_text(s, 64))
                        .collect();
                    cpl.filaments = cpl
                        .filaments
                        .iter()
                        .take(MAX_PUBLIC_FILAMENTS)
                        .map(FilamentInfo::sanitized)
                        .collect();
                    cpl
                })
                .collect();
            ctm.filaments = ctm
                .filaments
                .iter()
                .take(MAX_PUBLIC_FILAMENTS)
                .map(FilamentInfo::sanitized)
                .collect();
            pub_sum.three_mf = Some(ctm);
        }
        if let Some(pr) = &self.print {
            let mut cpr = pr.clone();
            cpr.slicer = sanitize_model_text(&cpr.slicer, MAX_PUBLIC_LABEL_RUNES);
            cpr.printer_model = sanitize_model_text(&cpr.printer_model, MAX_PUBLIC_LABEL_RUNES);
            cpr.bed_type = sanitize_model_text(&cpr.bed_type, MAX_PUBLIC_LABEL_RUNES);
            cpr.infill_density = sanitize_model_text(&cpr.infill_density, 32);
            cpr.infill_pattern = sanitize_model_text(&cpr.infill_pattern, 64);
            cpr.support_type = sanitize_model_text(&cpr.support_type, 64);
            cpr.brim_type = sanitize_model_text(&cpr.brim_type, 64);
            cpr.filaments = cpr
                .filaments
                .iter()
                .take(MAX_PUBLIC_FILAMENTS)
                .map(FilamentInfo::sanitized)
                .collect();
            cpr.features = cpr
                .features
                .iter()
                .take(MAX_PUBLIC_LIST_ENTRIES)
                .map(|feat| GcodeFeatureStat {
                    name: sanitize_model_text(&feat.name, 64),
                    segments: feat.segments,
                    extrusion_mm: feat.extrusion_mm,
                })
                .collect();
            pub_sum.print = Some(cpr);
        }
        if let Some(cad) = &self.cad {
            let mut ccad = cad.clone();
            ccad.schema = sanitize_model_text(&ccad.schema, MAX_PUBLIC_LABEL_RUNES);
            ccad.product_names = ccad
                .product_names
                .iter()
                .take(MAX_PUBLIC_LIST_ENTRIES)
                .map(|p| sanitize_model_text(p, MAX_PUBLIC_LABEL_RUNES))
                .collect();
            pub_sum.cad = Some(ccad);
        }
        if let Some(f) = &self.furniture {
            let pf = FurnitureMetadata {
                source: sanitize_model_text(&f.source, 64),
                project_name: sanitize_model_text(&f.project_name, MAX_PUBLIC_LABEL_RUNES),
                default_thickness_mm: f.default_thickness_mm,
                panel_count: f.panel_count,
                total_area_m2: f.total_area_m2,
                estimated_sheets: f.estimated_sheets,
                sheet_format_mm: sanitize_model_text(&f.sheet_format_mm, 64),
                total_edge_banding_m: f.total_edge_banding_m,
                companion_cutlist: String::new(),
                blocks: f
                    .blocks
                    .iter()
                    .take(MAX_PUBLIC_LIST_ENTRIES)
                    .map(|b| sanitize_model_text(b, MAX_PUBLIC_LABEL_RUNES))
                    .collect(),
                edge_bandings: f
                    .edge_bandings
                    .iter()
                    .take(MAX_PUBLIC_LIST_ENTRIES)
                    .map(|eb| EdgeBandingSummary {
                        spec: sanitize_model_text(&eb.spec, MAX_PUBLIC_LABEL_RUNES),
                        total_meters: eb.total_meters,
                        panel_count: eb.panel_count,
                    })
                    .collect(),
                hardware: f
                    .hardware
                    .iter()
                    .take(MAX_PUBLIC_LIST_ENTRIES)
                    .map(|hw| HardwareSummary {
                        name: sanitize_model_text(&hw.name, MAX_PUBLIC_LABEL_RUNES),
                        count: hw.count,
                        note: sanitize_model_text(&hw.note, MAX_PUBLIC_LABEL_RUNES),
                    })
                    .collect(),
                panels: Vec::new(),
            };
            pub_sum.furniture = Some(pf);
        }
        pub_sum
    }
}
