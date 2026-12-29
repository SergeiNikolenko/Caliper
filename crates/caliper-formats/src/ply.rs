//! Stanford PLY inspector (ASCII geometry + binary/large metadata).

use crate::error::{FormatError, FormatResult};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use crate::mesh::{EdgeTracking, MeshAccum, Vec3};
use crate::sanitize::{
    MAX_LINE_BYTES_4M, is_finite, read_lossy_line_capped, safe_inspect_io_error,
};
use crate::types::{ManifoldReport, Summary};

const MAX_ASCII_PLY_VERTICES: usize = 500_000;

pub fn inspect_ply(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut raw_buf = Vec::new();
    let mut first = String::new();
    let first_len =
        read_lossy_line_capped(&mut reader, &mut raw_buf, &mut first, MAX_LINE_BYTES_4M)
            .map_err(|_| FormatError::from("invalid PLY header".to_owned()))?;
    if first_len == 0 || first.trim() != "ply" {
        return Err(FormatError::from("invalid PLY header".to_owned()));
    }

    let mut is_ascii = false;
    let mut has_format = false;
    let mut vert_count = 0usize;
    let mut face_count = 0usize;
    let mut cur_element = String::new();
    let mut has_color = false;
    let mut x_idx: Option<usize> = None;
    let mut y_idx: Option<usize> = None;
    let mut z_idx: Option<usize> = None;
    let mut vert_prop_idx = 0usize;
    let mut line = String::new();

    loop {
        let read = read_lossy_line_capped(&mut reader, &mut raw_buf, &mut line, MAX_LINE_BYTES_4M)
            .map_err(|_| FormatError::from("unterminated PLY header".to_owned()))?;
        if read == 0 {
            return Err(FormatError::from("unterminated PLY header".to_owned()));
        }
        let trimmed = line.trim();
        if trimmed == "end_header" {
            break;
        }
        let fields: Vec<&str> = trimmed.split_whitespace().collect();
        if fields.is_empty() || fields[0] == "comment" || fields[0] == "obj_info" {
            continue;
        }
        match fields[0] {
            "format" => {
                if fields.len() >= 2 {
                    has_format = true;
                    if fields[1] == "ascii" {
                        is_ascii = true;
                    }
                }
            }
            "element" => {
                cur_element.clear();
                if fields.len() >= 3 {
                    let Ok(cnt) = fields[2].parse::<usize>() else {
                        return Err(FormatError::from("invalid PLY element count".to_owned()));
                    };
                    fields[1].clone_into(&mut cur_element);
                    if fields[1] == "vertex" {
                        vert_count = cnt;
                        vert_prop_idx = 0;
                    } else if fields[1] == "face" {
                        face_count = cnt;
                    }
                }
            }
            "property" if cur_element == "vertex" && fields.len() >= 3 => {
                if fields[1] == "list" {
                    vert_prop_idx += 1;
                    continue;
                }
                let prop = fields.last().copied().unwrap_or("").to_ascii_lowercase();
                match prop.as_str() {
                    "x" => x_idx = Some(vert_prop_idx),
                    "y" => y_idx = Some(vert_prop_idx),
                    "z" => z_idx = Some(vert_prop_idx),
                    "red" | "r" | "diffuse_red" => has_color = true,
                    _ => {}
                }
                vert_prop_idx += 1;
            }
            _ => {}
        }
    }
    if !has_format {
        return Err(FormatError::from(
            "PLY header missing format declaration".to_owned(),
        ));
    }
    if vert_count > 0 && (x_idx.is_none() || y_idx.is_none() || z_idx.is_none()) {
        return Err(FormatError::from(
            "PLY vertex element missing x/y/z properties".to_owned(),
        ));
    }

    s.vertices = vert_count;
    s.point_cloud = face_count == 0 && vert_count > 0;
    s.has_vertex_colors = has_color;

    if is_ascii
        && vert_count > 0
        && vert_count <= MAX_ASCII_PLY_VERTICES
        && let (Some(xi), Some(yi), Some(zi)) = (x_idx, y_idx, z_idx)
    {
        let mut acc = MeshAccum::new(if face_count > 0 {
            EdgeTracking::Enabled
        } else {
            EdgeTracking::Disabled
        });
        let mut verts: Vec<Vec3> = Vec::with_capacity(vert_count);
        let min_cols = xi.max(yi).max(zi) + 1;
        for _ in 0..vert_count {
            let read =
                read_lossy_line_capped(&mut reader, &mut raw_buf, &mut line, MAX_LINE_BYTES_4M)
                    .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
            if read == 0 {
                break;
            }
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < min_cols {
                return Err(FormatError::from(
                    "PLY vertex line has fewer columns than declared".to_owned(),
                ));
            }
            let (Ok(x), Ok(y), Ok(z)) = (
                fields[xi].parse::<f64>(),
                fields[yi].parse::<f64>(),
                fields[zi].parse::<f64>(),
            ) else {
                return Err(FormatError::from(
                    "PLY contains invalid or non-finite vertex coordinates".to_owned(),
                ));
            };
            if !is_finite(x) || !is_finite(y) || !is_finite(z) {
                return Err(FormatError::from(
                    "PLY contains invalid or non-finite vertex coordinates".to_owned(),
                ));
            }
            let vert = [x, y, z];
            verts.push(vert);
            acc.expand(vert)?;
        }
        for _ in 0..face_count {
            let read =
                read_lossy_line_capped(&mut reader, &mut raw_buf, &mut line, MAX_LINE_BYTES_4M)
                    .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
            if read == 0 {
                break;
            }
            let fields: Vec<&str> = line.split_whitespace().collect();
            if fields.len() < 4 {
                continue;
            }
            let Ok(cnt) = fields[0].parse::<usize>() else {
                continue;
            };
            if cnt < 3 || fields.len() - 1 < cnt {
                continue;
            }
            let Ok(i0) = fields[1].parse::<usize>() else {
                continue;
            };
            if i0 >= verts.len() {
                continue;
            }
            for j in 2..cnt {
                if let (Ok(ia), Ok(ib)) =
                    (fields[j].parse::<usize>(), fields[j + 1].parse::<usize>())
                    && ia < verts.len()
                    && ib < verts.len()
                {
                    acc.add_tri(verts[i0], verts[ia], verts[ib])?;
                }
            }
        }
        return acc.finalize_into(s);
    }

    if s.point_cloud {
        s.manifold = Some(ManifoldReport {
            status: "inapplicable".to_owned(),
            checked: false,
            reason: "point_cloud".to_owned(),
            ..ManifoldReport::default()
        });
    } else {
        s.provisional = true;
        s.manifold = Some(ManifoldReport {
            status: "unchecked".to_owned(),
            checked: false,
            reason: "binary_or_large_ply".to_owned(),
            ..ManifoldReport::default()
        });
    }
    Ok(())
}
