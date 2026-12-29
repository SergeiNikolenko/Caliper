//! Binary and ASCII STL inspector.

use crate::error::{FormatError, FormatResult};
use std::fs;
use std::path::Path;

use crate::mesh::{EdgeTracking, MAX_MANIFOLD_TRIANGLES, MeshAccum};
use crate::sanitize::{MAX_LINE_BYTES_4M, is_finite};
use crate::types::Summary;

const MAX_STL_TRIANGLES: usize = 10_000_000;

fn read_f32_le(bytes: &[u8]) -> f64 {
    let arr: [u8; 4] = [bytes[0], bytes[1], bytes[2], bytes[3]];
    f64::from(f32::from_le_bytes(arr))
}

pub fn inspect_stl(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| crate::sanitize::safe_inspect_io_error(&e))?;
    if data.len() < 15 {
        return Err(FormatError::from("STL file is too short".to_owned()));
    }

    let is_binary = if data.len() >= 84 {
        let tri_count = u32::from_le_bytes([data[80], data[81], data[82], data[83]]);
        84u64.saturating_add(u64::from(tri_count).saturating_mul(50)) == data.len() as u64
    } else {
        false
    };

    if is_binary {
        let tri_count = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
        if tri_count == 0 {
            return Err(FormatError::from("STL contains no triangles".to_owned()));
        }
        if tri_count > MAX_STL_TRIANGLES {
            return Err(FormatError::from(format!(
                "STL triangle count {tri_count} exceeds limit {MAX_STL_TRIANGLES}"
            )));
        }
        let mut acc = MeshAccum::new(if tri_count <= MAX_MANIFOLD_TRIANGLES {
            EdgeTracking::Enabled
        } else {
            EdgeTracking::Disabled
        });
        if tri_count > MAX_MANIFOLD_TRIANGLES {
            acc.mark_edge_budget_exceeded();
        } else {
            acc.reserve_triangles(tri_count);
        }
        for rec in data[84..].as_chunks::<50>().0 {
            let a = [
                read_f32_le(&rec[12..16]),
                read_f32_le(&rec[16..20]),
                read_f32_le(&rec[20..24]),
            ];
            let b = [
                read_f32_le(&rec[24..28]),
                read_f32_le(&rec[28..32]),
                read_f32_le(&rec[32..36]),
            ];
            let c = [
                read_f32_le(&rec[36..40]),
                read_f32_le(&rec[40..44]),
                read_f32_le(&rec[44..48]),
            ];
            acc.add_tri(a, b, c)?;
        }
        s.vertices = tri_count * 3;
        return acc.finalize_into(s);
    }

    let mut acc = MeshAccum::new(EdgeTracking::Enabled);
    let mut verts = [[0.0f64; 3]; 3];
    let mut v_idx = 0usize;
    for raw_slice in data.split(|&b| b == b'\n') {
        if raw_slice.len() > MAX_LINE_BYTES_4M {
            return Err(FormatError::from("could not read file".to_owned()));
        }
        let line_cow = String::from_utf8_lossy(raw_slice);
        let line = line_cow.trim();
        if !line.starts_with("vertex") {
            continue;
        }
        let mut parts = line.split_whitespace();
        let _kw = parts.next();
        let (Some(sx), Some(sy), Some(sz)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let (Ok(x), Ok(y), Ok(z)) = (sx.parse::<f64>(), sy.parse::<f64>(), sz.parse::<f64>())
        else {
            return Err(FormatError::from(
                "ASCII STL contains invalid or non-finite vertex coordinates".to_owned(),
            ));
        };
        if !is_finite(x) || !is_finite(y) || !is_finite(z) {
            return Err(FormatError::from(
                "ASCII STL contains invalid or non-finite vertex coordinates".to_owned(),
            ));
        }
        verts[v_idx] = [x, y, z];
        v_idx += 1;
        if v_idx == 3 {
            if acc.triangles >= MAX_STL_TRIANGLES {
                return Err(FormatError::from(format!(
                    "STL triangle count exceeds limit {MAX_STL_TRIANGLES}"
                )));
            }
            acc.add_tri(verts[0], verts[1], verts[2])?;
            v_idx = 0;
        }
    }
    if acc.triangles == 0 {
        return Err(FormatError::from(
            "STL contains no valid triangles".to_owned(),
        ));
    }
    s.vertices = acc.triangles * 3;
    acc.finalize_into(s)
}
