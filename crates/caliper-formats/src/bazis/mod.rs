//! Bazis-Mebelshchik script, XML, and cutlist CSV parsers plus furniture layout and summaries.

use crate::error::{FormatError, FormatResult};
pub mod script_eval;
pub mod script_lexer;
pub mod xml_csv;

use std::collections::{BTreeMap, HashMap};

use crate::sanitize::{ensure_finite_all, round2, round3};
use crate::types::{
    EdgeBandingSummary, FurnitureMetadata, FurniturePanelSummary, HardwareSummary, ManifoldReport,
    MaterialSummary, PartSummary, Summary,
};

pub use script_eval::inspect_bazis_script;
pub use xml_csv::{inspect_bazis_xml, inspect_furniture_csv};

pub const STANDARD_SHEET_AREA_M2: f64 = 2.8 * 2.07;

pub const MAX_BAZIS_SOURCE_BYTES: usize = 2 << 20;
pub const MAX_BAZIS_TOKENS: usize = 200_000;
pub const MAX_BAZIS_STEPS: usize = 200_000;
pub const MAX_BAZIS_DEPTH: usize = 64;
pub const MAX_BAZIS_STRING_BYTES: usize = 4 << 20;
pub const MAX_BAZIS_SINGLE_STRING: usize = 64 << 10;
pub const MAX_BAZIS_PANELS: usize = 10_000;
pub const MAX_BAZIS_PANEL_QTY: usize = 500;
pub const MAX_BAZIS_LOOP_ITERS: usize = 4_000;
pub const MAX_BAZIS_XML_NODES: usize = 50_000;
pub const MAX_BAZIS_CSV_ROWS: usize = 10_000;
pub const MAX_BAZIS_BUTTS_PER_PART: usize = 32;
pub const MAX_BAZIS_FIELD_BYTES: usize = 256;
pub const MAX_BAZIS_NOTE_BYTES: usize = 512;
pub const MAX_BAZIS_EXPANDED_BYTES: usize = 2 << 20;
pub const MAX_BAZIS_MATERIALS: usize = 128;
pub const MAX_BAZIS_BLOCKS: usize = 256;
pub const MAX_BAZIS_HARDWARE: usize = 256;
pub const MAX_BAZIS_EDGE_BANDINGS: usize = 128;

pub const ERR_NOT_CUTLIST_CSV: &str = "CSV does not match furniture / Bazis cutlist columns (expected part name, dimensions, and thickness/material/edge banding)";

#[must_use]
#[derive(Debug, Clone, Copy)]
pub(crate) struct DecorColor {
    pub hex: &'static str,
    pub textured: bool,
}

pub(crate) fn guess_decor_color(material: &str) -> DecorColor {
    let low = material.to_lowercase();
    if low.contains("дуб") || low.contains("oak") {
        DecorColor {
            hex: "#C59B6D",
            textured: true,
        }
    } else if low.contains("орех") || low.contains("walnut") {
        DecorColor {
            hex: "#7A5438",
            textured: true,
        }
    } else if low.contains("ясень") || low.contains("ash") {
        DecorColor {
            hex: "#D8C3A5",
            textured: true,
        }
    } else if low.contains("сосн")
        || low.contains("берёз")
        || low.contains("берез")
        || low.contains("бук")
        || low.contains("pine")
        || low.contains("birch")
        || low.contains("beech")
    {
        DecorColor {
            hex: "#D9B98B",
            textured: true,
        }
    } else if low.contains("венге") || low.contains("wenge") {
        DecorColor {
            hex: "#47342B",
            textured: true,
        }
    } else if low.contains("бел") || low.contains("white") {
        DecorColor {
            hex: "#F2F1ED",
            textured: false,
        }
    } else if low.contains("графит")
        || low.contains("антрацит")
        || low.contains("graphite")
        || low.contains("anthracite")
    {
        DecorColor {
            hex: "#4A4E54",
            textured: false,
        }
    } else if low.contains("черн") || low.contains("чёрн") || low.contains("black") {
        DecorColor {
            hex: "#2A2C30",
            textured: false,
        }
    } else if low.contains("кашемир")
        || low.contains("беж")
        || low.contains("cashmere")
        || low.contains("beige")
        || low.contains("крем")
    {
        DecorColor {
            hex: "#D9CFC1",
            textured: false,
        }
    } else if low.contains("сер") || low.contains("grey") || low.contains("gray") {
        DecorColor {
            hex: "#A6AAB0",
            textured: false,
        }
    } else if low.contains("шалф")
        || low.contains("зел")
        || low.contains("sage")
        || low.contains("green")
    {
        DecorColor {
            hex: "#8FA696",
            textured: false,
        }
    } else if low.contains("син") || low.contains("blue") || low.contains("индиго") {
        DecorColor {
            hex: "#5C7691",
            textured: false,
        }
    } else if low.contains("стекл")
        || low.contains("зеркал")
        || low.contains("glass")
        || low.contains("mirror")
    {
        DecorColor {
            hex: "#BFD7E3",
            textured: false,
        }
    } else if low.contains("хдф") || low.contains("двп") || low.contains("hdf") {
        DecorColor {
            hex: "#D6CEBF",
            textured: false,
        }
    } else {
        DecorColor {
            hex: "#D8D5CE",
            textured: false,
        }
    }
}

#[must_use]
pub fn infer_edge_sides(spec: &str) -> i32 {
    let low = spec.trim().to_lowercase();
    if low.is_empty() || low == "-" || low == "нет" || low == "none" || low == "0" {
        return 0;
    }
    if low.contains("по 4")
        || low.contains("4 сторон")
        || low.contains("4-м")
        || low.contains("периметр")
        || low.contains("кругом")
        || low.contains("all 4")
    {
        return 4;
    }
    if low.contains("по 3") || low.contains("3 сторон") {
        return 3;
    }
    if low.contains("по 2") || low.contains("2 сторон") {
        return 2;
    }
    if low.contains("по 1") || low.contains("1 сторон") || low.contains("лицев") {
        return 1;
    }
    4
}

#[must_use]
pub fn compute_edge_length_m(length_mm: f64, width_mm: f64, sides: i32) -> f64 {
    match sides {
        4 => round3(2.0 * (length_mm + width_mm) / 1000.0),
        3 => round3(2.0f64.mul_add(length_mm, width_mm) / 1000.0),
        2 => round3(2.0 * length_mm / 1000.0),
        1 => round3(length_mm / 1000.0),
        _ => 0.0,
    }
}

#[must_use]
pub fn infer_grain(material: &str) -> String {
    let low = material.to_lowercase();
    if low.contains("вдоль высоты")
        || low.contains("(б)")
        || low.contains("вдоль б")
        || low.contains("vertical")
    {
        return "along-B".to_owned();
    }
    if low.contains("вдоль длины")
        || low.contains("(а)")
        || low.contains("вдоль а")
        || low.contains("horizontal")
    {
        return "along-A".to_owned();
    }
    if guess_decor_color(material).textured {
        return "along-A".to_owned();
    }
    String::new()
}

pub fn validate_bazis_panel_strings(
    name: &str,
    block: &str,
    material: &str,
    edge: &str,
    note: &str,
) -> FormatResult<()> {
    if name.len() > MAX_BAZIS_FIELD_BYTES {
        return Err(FormatError::from(format!(
            "panel name exceeds {MAX_BAZIS_FIELD_BYTES}-byte limit"
        )));
    }
    if block.len() > MAX_BAZIS_FIELD_BYTES {
        return Err(FormatError::from(format!(
            "panel block name exceeds {MAX_BAZIS_FIELD_BYTES}-byte limit"
        )));
    }
    if material.len() > MAX_BAZIS_FIELD_BYTES {
        return Err(FormatError::from(format!(
            "panel material name exceeds {MAX_BAZIS_FIELD_BYTES}-byte limit"
        )));
    }
    if edge.len() > MAX_BAZIS_FIELD_BYTES {
        return Err(FormatError::from(format!(
            "panel edge banding exceeds {MAX_BAZIS_FIELD_BYTES}-byte limit"
        )));
    }
    if note.len() > MAX_BAZIS_NOTE_BYTES {
        return Err(FormatError::from(format!(
            "panel note exceeds {MAX_BAZIS_NOTE_BYTES}-byte limit"
        )));
    }
    Ok(())
}

pub fn layout_flat_panels(panels: &mut [FurniturePanelSummary]) {
    const GAP: f64 = 30.0;
    const MAX_ROW_W: f64 = 2400.0;
    let mut cur_x = 0.0_f64;
    let mut cur_y = 0.0_f64;
    let mut row_depth = 0.0_f64;
    let mut last_mat = String::new();
    for p in panels {
        if !last_mat.is_empty() && p.material != last_mat {
            cur_x = 0.0;
            cur_y += row_depth + GAP * 2.5;
            row_depth = 0.0;
        }
        if cur_x > 0.0 && cur_x + p.length_mm > MAX_ROW_W {
            cur_x = 0.0;
            cur_y += row_depth + GAP;
            row_depth = 0.0;
        }
        p.min_mm = [round2(cur_x), round2(cur_y), 0.0];
        p.max_mm = [
            round2(cur_x + p.length_mm),
            round2(cur_y + p.width_mm),
            round2(p.thickness_mm),
        ];
        cur_x += p.length_mm + GAP;
        if p.width_mm > row_depth {
            row_depth = p.width_mm;
        }
        last_mat.clone_from(&p.material);
    }
}

struct MatAgg {
    name: String,
    color: String,
    thick: f64,
    count: usize,
    area_m2: f64,
    textured: bool,
}

#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub(crate) fn finalize_furniture_summary(
    s: &mut Summary,
    source: &str,
    project_name: &str,
    default_thick: f64,
    companion_cutlist: &str,
    blocks: Vec<String>,
    hardware: &HashMap<String, usize>,
    panels: Vec<FurniturePanelSummary>,
) -> FormatResult<()> {
    if project_name.len() > MAX_BAZIS_FIELD_BYTES {
        return Err(FormatError::from(format!(
            "project name exceeds {MAX_BAZIS_FIELD_BYTES}-byte limit"
        )));
    }
    if blocks.len() > MAX_BAZIS_BLOCKS {
        return Err(FormatError::from(format!(
            "furniture model exceeds maximum block count ({MAX_BAZIS_BLOCKS})"
        )));
    }
    if hardware.len() > MAX_BAZIS_HARDWARE {
        return Err(FormatError::from(format!(
            "furniture model exceeds maximum hardware entries ({MAX_BAZIS_HARDWARE})"
        )));
    }

    let mut min_b = [f64::INFINITY; 3];
    let mut max_b = [f64::NEG_INFINITY; 3];
    let mut total_area_m2 = 0.0_f64;
    let mut total_vol_cm3 = 0.0_f64;
    let mut total_surf_cm2 = 0.0_f64;
    let mut total_edge_m = 0.0_f64;
    let mut expanded_bytes = 0_usize;

    let mut mat_map: HashMap<String, usize> = HashMap::new();
    let mut mats: Vec<MatAgg> = Vec::new();
    let mut edge_map: HashMap<String, usize> = HashMap::new();
    let mut edges: Vec<EdgeBandingSummary> = Vec::new();

    for p in &panels {
        validate_bazis_panel_strings(&p.name, &p.block, &p.material, &p.edge_banding, &p.note)?;
        expanded_bytes = expanded_bytes.saturating_add(
            p.id.len()
                + p.name.len()
                + p.block.len()
                + p.material.len()
                + p.edge_banding.len()
                + p.note.len(),
        );
        if expanded_bytes > MAX_BAZIS_EXPANDED_BYTES {
            return Err(FormatError::from(format!(
                "furniture model exceeds expanded metadata budget ({} KiB)",
                MAX_BAZIS_EXPANDED_BYTES >> 10
            )));
        }
        for a in 0..3 {
            if p.min_mm[a] < min_b[a] {
                min_b[a] = p.min_mm[a];
            }
            if p.max_mm[a] > max_b[a] {
                max_b[a] = p.max_mm[a];
            }
        }
        let dx = (p.max_mm[0] - p.min_mm[0]).abs();
        let dy = (p.max_mm[1] - p.min_mm[1]).abs();
        let dz = (p.max_mm[2] - p.min_mm[2]).abs();
        let vol_cm3 = round2((dx * dy * dz) / 1000.0);
        total_vol_cm3 += vol_cm3;
        total_surf_cm2 += 2.0 * (dx * dy + dy * dz + dx * dz) / 100.0;
        total_area_m2 += p.area_m2;
        total_edge_m += p.edge_length_m;

        s.parts.push(PartSummary {
            id: p.id.clone(),
            name: p.name.clone(),
            triangles: 12,
            color: p.color.clone(),
            dimensions: Some([round2(dx), round2(dy), round2(dz)]),
            volume_cm3: Some(vol_cm3),
            extruder: 0,
            plate_id: 0,
        });

        let m_key = format!("{}|{:.1}", p.material, p.thickness_mm);
        if let Some(&idx) = mat_map.get(&m_key) {
            mats[idx].count += 1;
            mats[idx].area_m2 += p.area_m2;
        } else {
            if mats.len() >= MAX_BAZIS_MATERIALS {
                return Err(FormatError::from(format!(
                    "furniture model exceeds maximum distinct material count ({MAX_BAZIS_MATERIALS})"
                )));
            }
            let dc = guess_decor_color(&p.material);
            let (col, wood) = (dc.hex, dc.textured);
            let idx = mats.len();
            mats.push(MatAgg {
                name: p.material.clone(),
                color: col.to_owned(),
                thick: p.thickness_mm,
                count: 1,
                area_m2: p.area_m2,
                textured: wood,
            });
            mat_map.insert(m_key, idx);
        }

        if !p.edge_banding.is_empty() && p.edge_length_m > 0.0 {
            if let Some(&idx) = edge_map.get(&p.edge_banding) {
                edges[idx].total_meters += p.edge_length_m;
                edges[idx].panel_count += 1;
            } else {
                if edges.len() >= MAX_BAZIS_EDGE_BANDINGS {
                    return Err(FormatError::from(format!(
                        "furniture model exceeds maximum edge-banding variants ({MAX_BAZIS_EDGE_BANDINGS})"
                    )));
                }
                let idx = edges.len();
                edges.push(EdgeBandingSummary {
                    spec: p.edge_banding.clone(),
                    total_meters: p.edge_length_m,
                    panel_count: 1,
                });
                edge_map.insert(p.edge_banding.clone(), idx);
            }
        }
    }

    for ma in mats {
        s.materials.push(MaterialSummary {
            name: ma.name,
            color: ma.color,
            part_count: ma.count,
            area_m2: round3(ma.area_m2),
            thickness_mm: round2(ma.thick),
            textured: ma.textured,
        });
    }
    for ea in &mut edges {
        ea.total_meters = round2(ea.total_meters);
    }

    let mut hw_names: Vec<&String> = hardware.keys().collect();
    hw_names.sort();
    let hw_list: Vec<HardwareSummary> = hw_names
        .into_iter()
        .map(|k| HardwareSummary {
            name: k.clone(),
            count: hardware.get(k).copied().unwrap_or(0),
            note: String::new(),
        })
        .collect();

    let bbox = [
        round3(min_b[0]),
        round3(min_b[1]),
        round3(min_b[2]),
        round3(max_b[0]),
        round3(max_b[1]),
        round3(max_b[2]),
    ];
    let dims = [
        round2(max_b[0] - min_b[0]),
        round2(max_b[1] - min_b[1]),
        round2(max_b[2] - min_b[2]),
    ];
    let vol_cm3 = round2(total_vol_cm3);
    let surf_cm2 = round2(total_surf_cm2);
    ensure_finite_all(&bbox)?;
    ensure_finite_all(&dims)?;
    ensure_finite_all(&[vol_cm3, surf_cm2])?;
    s.bbox = Some(bbox);
    s.dimensions_mm = Some(dims);
    s.triangles = panels.len() * 12;
    s.vertices = panels.len() * 8;
    s.volume_cm3 = Some(vol_cm3);
    s.surface_area_cm2 = Some(surf_cm2);
    s.manifold = Some(ManifoldReport {
        status: "watertight".to_owned(),
        checked: true,
        watertight: Some(true),
        open_edges: Some(0),
        non_manifold_edges: Some(0),
        inverted_winding: Some(false),
        ..ManifoldReport::default()
    });

    let mut mass = BTreeMap::new();
    mass.insert("ЛДСП".to_owned(), round2(total_vol_cm3 * 0.68));
    mass.insert("МДФ".to_owned(), round2(total_vol_cm3 * 0.76));
    mass.insert("Фанера".to_owned(), round2(total_vol_cm3 * 0.65));
    s.estimated_mass_g = mass;

    let est_sheets = round2((total_area_m2 * 1.15) / STANDARD_SHEET_AREA_M2);
    s.furniture = Some(FurnitureMetadata {
        source: source.to_owned(),
        project_name: project_name.to_owned(),
        default_thickness_mm: round2(default_thick),
        panel_count: panels.len(),
        total_area_m2: round3(total_area_m2),
        estimated_sheets: est_sheets,
        sheet_format_mm: "2800×2070".to_owned(),
        total_edge_banding_m: round2(total_edge_m),
        companion_cutlist: companion_cutlist.to_owned(),
        blocks,
        edge_bandings: edges,
        hardware: hw_list,
        panels,
    });
    Ok(())
}
