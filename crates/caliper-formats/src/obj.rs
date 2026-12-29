//! Wavefront OBJ and companion MTL inspector.

use crate::error::{FormatError, FormatResult};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use crate::companions::CompanionCollector;
use crate::mesh::{EdgeTracking, MeshAccum, Vec3};
use crate::sanitize::{
    MAX_LINE_BYTES_1M, MAX_LINE_BYTES_4M, is_finite, read_lossy_line_capped, safe_inspect_io_error,
};
use crate::types::{MaterialSummary, PartSummary, Summary};

const MAX_OBJ_MATERIALS: usize = 256;
const MAX_MATERIAL_NAME_BYTES: usize = 256;

struct ObjSection {
    name: String,
    from_decl: bool,
    geom_type: &'static str,
    has_verts: bool,
    triangles: usize,
}

pub fn inspect_obj(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let base_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let mut verts: Vec<Vec3> = Vec::new();
    let mut acc = MeshAccum::new(EdgeTracking::Enabled);
    let mut companions = CompanionCollector::new(base_dir);
    let mut objects = vec![ObjSection {
        name: String::new(),
        from_decl: false,
        geom_type: "",
        has_verts: false,
        triangles: 0,
    }];
    let mut cur_idx = 0usize;

    let mut reader = BufReader::new(file);
    let mut raw_buf = Vec::new();
    let mut raw_line = String::new();
    loop {
        let bytes_read =
            read_lossy_line_capped(&mut reader, &mut raw_buf, &mut raw_line, MAX_LINE_BYTES_4M)
                .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if bytes_read == 0 {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.is_empty() {
            continue;
        }
        match fields[0] {
            "v" => {
                if fields.len() >= 4 {
                    let (Ok(x), Ok(y), Ok(z)) = (
                        fields[1].parse::<f64>(),
                        fields[2].parse::<f64>(),
                        fields[3].parse::<f64>(),
                    ) else {
                        return Err(FormatError::from(
                            "OBJ contains invalid or non-finite vertex coordinates".to_owned(),
                        ));
                    };
                    if !is_finite(x) || !is_finite(y) || !is_finite(z) {
                        return Err(FormatError::from(
                            "OBJ contains invalid or non-finite vertex coordinates".to_owned(),
                        ));
                    }
                    let vert = [x, y, z];
                    verts.push(vert);
                    acc.expand(vert)?;
                }
            }
            "o" | "g" => {
                let name = line.get(1..).map_or("", str::trim).to_owned();
                if objects[cur_idx].from_decl {
                    objects.push(ObjSection {
                        name,
                        from_decl: true,
                        geom_type: "",
                        has_verts: false,
                        triangles: 0,
                    });
                    cur_idx = objects.len() - 1;
                } else {
                    objects[cur_idx].name = name;
                    objects[cur_idx].from_decl = true;
                }
            }
            "mtllib" => {
                if fields.len() >= 2 {
                    let mtl_ref = line.strip_prefix("mtllib").unwrap_or("").trim();
                    match companions.read_authorized(base_dir, mtl_ref) {
                        Ok(Some((rel, raw_mtl))) => {
                            let rem = MAX_OBJ_MATERIALS.saturating_sub(s.materials.len());
                            if rem > 0 {
                                let mtl_path = base_dir.join(&rel);
                                let mtl_dir = mtl_path.parent().unwrap_or(base_dir);
                                let mats =
                                    collect_mtl_textures(mtl_dir, &raw_mtl, &mut companions, rem);
                                s.materials.extend(mats);
                            }
                        }
                        Ok(None) => {}
                        Err(err) if err.is_unauthorized() => {}
                        Err(err) => return Err(FormatError::from(err.into_message())),
                    }
                }
            }
            "l" => {
                if fields.len() >= 3 {
                    objects[cur_idx].geom_type = "Line";
                    objects[cur_idx].has_verts = true;
                }
            }
            "p" => {
                if fields.len() >= 2 {
                    objects[cur_idx].geom_type = "Points";
                    objects[cur_idx].has_verts = true;
                }
            }
            "f" if fields.len() >= 4 => {
                let mut idxs = Vec::with_capacity(fields.len() - 1);
                for tok in &fields[1..] {
                    let v_str = tok.split('/').next().unwrap_or("");
                    let Ok(raw_idx) = v_str.parse::<isize>() else {
                        continue;
                    };
                    let resolved = match raw_idx.cmp(&0) {
                        std::cmp::Ordering::Less => isize::try_from(verts.len())
                            .ok()
                            .and_then(|len| len.checked_add(raw_idx)),
                        std::cmp::Ordering::Greater => raw_idx.checked_sub(1),
                        std::cmp::Ordering::Equal => None,
                    };
                    if let Some(idx) = resolved
                        && let Ok(u) = usize::try_from(idx)
                        && u < verts.len()
                    {
                        idxs.push(u);
                    }
                }
                if idxs.len() >= 3 {
                    objects[cur_idx].has_verts = true;
                    for i in 1..(idxs.len() - 1) {
                        acc.add_tri(verts[idxs[0]], verts[idxs[i]], verts[idxs[i + 1]])?;
                        objects[cur_idx].triangles += 1;
                    }
                }
            }
            _ => {}
        }
    }

    s.vertices = verts.len();
    acc.finalize_into(s)?;
    let mut part_idx = 0usize;
    for obj in objects {
        if !obj.has_verts || !obj.geom_type.is_empty() {
            continue;
        }
        let display_name = if obj.name.is_empty() {
            format!("Mesh {}", part_idx + 1)
        } else {
            obj.name
        };
        s.parts.push(PartSummary {
            id: format!("obj-{part_idx}"),
            name: display_name,
            triangles: obj.triangles,
            ..PartSummary::default()
        });
        part_idx += 1;
    }
    s.companions = companions.list();
    s.verified_companions = companions.verified_list();
    Ok(())
}

fn truncate_bytes_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        if idx + ch.len_utf8() > max_bytes {
            break;
        }
        end = idx + ch.len_utf8();
    }
    s[..end].to_owned()
}

fn clamp_rgb_byte(v: f64) -> u8 {
    if v <= 0.0 {
        0
    } else if v >= 1.0 {
        255
    } else {
        (v * 255.0).round() as u8
    }
}

fn collect_mtl_textures(
    mtl_dir: &Path,
    raw_mtl: &[u8],
    companions: &mut CompanionCollector,
    max_mats: usize,
) -> Vec<MaterialSummary> {
    let mut mats: Vec<MaterialSummary> = Vec::new();
    let mut cur_idx: Option<usize> = None;
    for raw_bytes in raw_mtl.split(|&b| b == b'\n') {
        let raw_bytes = raw_bytes.strip_suffix(b"\r").unwrap_or(raw_bytes);
        if raw_bytes.len() > MAX_LINE_BYTES_1M {
            break;
        }
        let raw_line = String::from_utf8_lossy(raw_bytes);
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.is_empty() {
            continue;
        }
        let lower = fields[0].to_ascii_lowercase();
        if lower == "newmtl" && fields.len() >= 2 {
            if mats.len() >= max_mats {
                cur_idx = None;
                continue;
            }
            let raw_name = line.strip_prefix(fields[0]).unwrap_or("").trim();
            let name = truncate_bytes_utf8(raw_name, MAX_MATERIAL_NAME_BYTES);
            mats.push(MaterialSummary {
                name,
                ..MaterialSummary::default()
            });
            cur_idx = Some(mats.len() - 1);
        } else if lower == "kd" && fields.len() >= 4 {
            if let Some(idx) = cur_idx
                && let (Ok(r), Ok(g), Ok(b)) = (
                    fields[1].parse::<f64>(),
                    fields[2].parse::<f64>(),
                    fields[3].parse::<f64>(),
                )
            {
                mats[idx].color = format!(
                    "#{:02X}{:02X}{:02X}",
                    clamp_rgb_byte(r),
                    clamp_rgb_byte(g),
                    clamp_rgb_byte(b)
                );
            }
        } else if (lower.starts_with("map_") || lower == "bump" || lower == "disp")
            && fields.len() >= 2
            && let Some(&last) = fields.last()
        {
            let _ = companions.add(mtl_dir, last);
            if let Some(idx) = cur_idx {
                mats[idx].textured = true;
            }
        }
    }
    mats
}
