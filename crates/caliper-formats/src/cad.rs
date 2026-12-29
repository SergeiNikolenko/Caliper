//! STEP, IGES, BREP, Rhino 3DM, and DXF inspectors.

use crate::error::{FormatError, FormatResult};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

use crate::MAX_INSPECT_FILE_BYTES;
use crate::sanitize::{
    MAX_LINE_BYTES_1M, MAX_LINE_BYTES_2M, ensure_finite_all, is_finite, read_capped_line_bytes,
    read_lossy_line_capped, round2, round3, safe_inspect_io_error,
};
use crate::types::{CADMetadata, ManifoldReport, PartSummary, Summary};

static RE_STEP_SCHEMA: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'").ok());
static RE_STEP_PRODUCT: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"PRODUCT\s*\(\s*'([^']*)'\s*,\s*'([^']*)'").ok());
static RE_STEP_SOLID: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"MANIFOLD_SOLID_BREP\s*\(").ok());

fn validate_iges(reader: impl Read) -> FormatResult<()> {
    let mut buf_reader = BufReader::new(reader);
    let mut seen = [false; 256];
    let mut lines = 0usize;
    let mut raw = Vec::new();
    loop {
        let n =
            read_capped_line_bytes(&mut buf_reader, &mut raw, MAX_LINE_BYTES_1M).map_err(|e| {
                if e.kind() == std::io::ErrorKind::InvalidData {
                    FormatError::from(
                        "invalid IGES record length (expected 80-column records)".to_owned(),
                    )
                } else {
                    FormatError::from(safe_inspect_io_error(&e))
                }
            })?;
        if n == 0 {
            break;
        }
        let mut end = raw.len();
        while end > 0 && matches!(raw[end - 1], b'\r' | b'\n') {
            end -= 1;
        }
        if end == 0 {
            continue;
        }
        let bytes = &raw[..end];
        if bytes.len() != 80 {
            return Err(FormatError::from(
                "invalid IGES record length (expected 80-column records)".to_owned(),
            ));
        }
        let sec = bytes[72];
        match sec {
            b'S' | b'G' | b'D' | b'P' | b'T' => seen[sec as usize] = true,
            _ => return Err(FormatError::from("invalid IGES section marker".to_owned())),
        }
        let seq = std::str::from_utf8(&bytes[73..80])
            .map_err(|_| FormatError::from("invalid IGES record sequence number".to_owned()))?
            .trim();
        if seq.is_empty() {
            return Err(FormatError::from(
                "missing IGES record sequence number".to_owned(),
            ));
        }
        seq.parse::<i64>()
            .map_err(|_| FormatError::from("invalid IGES record sequence number".to_owned()))?;
        lines += 1;
    }
    if lines < 5 || !seen[b'S' as usize] || !seen[b'G' as usize] || !seen[b'T' as usize] {
        return Err(FormatError::from(
            "invalid IGES file: missing required Start/Global/Terminate sections".to_owned(),
        ));
    }
    Ok(())
}

pub fn inspect_cad_text(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut cad = CADMetadata {
        provisional: true,
        ..CADMetadata::default()
    };
    s.provisional = true;
    if s.format == "step" {
        let mut data = Vec::new();
        file.take(MAX_INSPECT_FILE_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if (data.len() as u64) > MAX_INSPECT_FILE_BYTES {
            return Err(FormatError::from(
                "STEP file exceeds inspection size limit".to_owned(),
            ));
        }
        let text = String::from_utf8_lossy(&data);
        if !text.contains("ISO-10303-21") {
            return Err(FormatError::from(
                "file does not contain ISO-10303-21 STEP header".to_owned(),
            ));
        }
        if let Some(re) = RE_STEP_SCHEMA.as_ref()
            && let Some(cap) = re.captures(&text)
            && let Some(m) = cap.get(1)
        {
            m.as_str().trim().clone_into(&mut cad.schema);
        }
        if let Some(re) = RE_STEP_PRODUCT.as_ref() {
            let mut seen = HashSet::new();
            for cap in re.captures_iter(&text).take(64) {
                let mut name = cap.get(2).map_or("", |m| m.as_str()).trim();
                if name.is_empty() {
                    name = cap.get(1).map_or("", |m| m.as_str()).trim();
                }
                if !name.is_empty() && seen.insert(name.to_owned()) {
                    cad.product_names.push(name.to_owned());
                }
            }
        }
        if let Some(re) = RE_STEP_SOLID.as_ref() {
            cad.solid_count = re.find_iter(&text).count();
        }
    } else {
        validate_iges(file.take(MAX_INSPECT_FILE_BYTES))?;
        "IGES".clone_into(&mut cad.schema);
    }
    s.cad = Some(cad);
    Ok(())
}

pub fn inspect_brep(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut buf = Vec::new();
    file.take(512)
        .read_to_end(&mut buf)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let head = String::from_utf8_lossy(&buf);
    if !head.contains("DBRep_DrawableShape") && !head.contains("CASCADE Topology") {
        return Err(FormatError::from(
            "invalid OpenCASCADE B-Rep (.brep) header".to_owned(),
        ));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "OpenCASCADE B-Rep".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_3dm(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut buf = Vec::new();
    file.take(40)
        .read_to_end(&mut buf)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let head = String::from_utf8_lossy(&buf);
    let trimmed = head.as_ref();
    if !head.starts_with("3D Geometry File Format") {
        return Err(FormatError::from(
            "invalid Rhino 3DM (.3dm) header".to_owned(),
        ));
    }
    let ver = trimmed
        .strip_prefix("3D Geometry File Format")
        .unwrap_or("")
        .split_whitespace()
        .next()
        .unwrap_or("");
    let schema = if ver.is_empty() {
        "Rhino 3DM".to_owned()
    } else {
        format!("Rhino 3DM v{ver}")
    };
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema,
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

fn dxf_unit_scale_to_mm(code: i32) -> f64 {
    match code {
        1 => 25.4,
        2 => 304.8,
        5 => 10.0,
        6 => 1000.0,
        _ => 1.0,
    }
}

pub fn inspect_dxf(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut raw_buf = Vec::new();
    let mut buf1 = String::new();
    let mut buf2 = String::new();
    let mut read_pair = || -> FormatResult<Option<(i32, String)>> {
        if read_lossy_line_capped(&mut reader, &mut raw_buf, &mut buf1, MAX_LINE_BYTES_2M)
            .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?
            == 0
        {
            return Ok(None);
        }
        if read_lossy_line_capped(&mut reader, &mut raw_buf, &mut buf2, MAX_LINE_BYTES_2M)
            .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?
            == 0
        {
            return Ok(None);
        }
        let code = buf1.trim().parse::<i32>().unwrap_or(-1);
        Ok(Some((code, buf2.trim().to_owned())))
    };

    let mut section = String::new();
    let mut ins_units = 4i32;
    let mut last_var = String::new();
    let mut in_entities = false;
    let mut cur_entity = String::new();
    let mut layer_counts: HashMap<String, usize> = HashMap::new();
    let mut entity_count = 0usize;
    let mut face_count = 0usize;
    let mut point_count = 0usize;
    let mut min_b = [f64::INFINITY; 3];
    let mut max_b = [f64::NEG_INFINITY; 3];
    let mut has_pts = false;
    let mut cur_x = 0.0f64;
    let mut cur_y = 0.0f64;
    let mut cur_z = 0.0f64;
    let mut has_x = false;
    let mut has_y = false;

    let flush_pt = |has_x: &mut bool,
                    has_y: &mut bool,
                    cur_x: f64,
                    cur_y: f64,
                    cur_z: &mut f64,
                    has_pts: &mut bool,
                    point_count: &mut usize,
                    min_b: &mut [f64; 3],
                    max_b: &mut [f64; 3]| {
        if *has_x && *has_y {
            let z = *cur_z;
            if is_finite(cur_x) && is_finite(cur_y) && is_finite(z) {
                *has_pts = true;
                *point_count += 1;
                min_b[0] = min_b[0].min(cur_x);
                max_b[0] = max_b[0].max(cur_x);
                min_b[1] = min_b[1].min(cur_y);
                max_b[1] = max_b[1].max(cur_y);
                min_b[2] = min_b[2].min(z);
                max_b[2] = max_b[2].max(z);
            }
            *has_x = false;
            *has_y = false;
            *cur_z = 0.0;
        }
    };

    while let Some((code, val)) = read_pair()? {
        if code == 0 {
            flush_pt(
                &mut has_x,
                &mut has_y,
                cur_x,
                cur_y,
                &mut cur_z,
                &mut has_pts,
                &mut point_count,
                &mut min_b,
                &mut max_b,
            );
            match val.as_str() {
                "SECTION" => {
                    if let Some((c2, v2)) = read_pair()?
                        && c2 == 2
                    {
                        section = v2.to_ascii_uppercase();
                        in_entities = section == "ENTITIES";
                    }
                }
                "ENDSEC" => {
                    in_entities = false;
                    section.clear();
                    cur_entity.clear();
                }
                _ => {
                    if in_entities {
                        cur_entity = val.to_ascii_uppercase();
                        if cur_entity != "VERTEX" && cur_entity != "SEQEND" {
                            entity_count += 1;
                        }
                        if cur_entity == "3DFACE" || cur_entity == "SOLID" {
                            face_count += 2;
                        }
                    }
                }
            }
            continue;
        }
        if section == "HEADER" {
            if code == 9 {
                last_var = val.to_ascii_uppercase();
            } else if last_var == "$INSUNITS"
                && code == 70
                && let Ok(u) = val.parse::<i32>()
            {
                ins_units = u;
            }
            continue;
        }
        if !in_entities || cur_entity.is_empty() {
            continue;
        }
        if code == 8 && !val.is_empty() {
            *layer_counts.entry(val).or_insert(0) += 1;
            continue;
        }
        if cur_entity == "TEXT" || cur_entity == "MTEXT" {
            continue;
        }
        match code {
            10..=13 => {
                flush_pt(
                    &mut has_x,
                    &mut has_y,
                    cur_x,
                    cur_y,
                    &mut cur_z,
                    &mut has_pts,
                    &mut point_count,
                    &mut min_b,
                    &mut max_b,
                );
                if let Ok(v) = val.parse::<f64>() {
                    cur_x = v;
                    has_x = true;
                }
            }
            20..=23 => {
                if let Ok(v) = val.parse::<f64>() {
                    cur_y = v;
                    has_y = true;
                }
            }
            30..=33 => {
                if let Ok(v) = val.parse::<f64>() {
                    cur_z = v;
                }
            }
            _ => {}
        }
    }
    flush_pt(
        &mut has_x,
        &mut has_y,
        cur_x,
        cur_y,
        &mut cur_z,
        &mut has_pts,
        &mut point_count,
        &mut min_b,
        &mut max_b,
    );
    if entity_count == 0 {
        return Err(FormatError::from(
            "DXF file contains no drawable entities".to_owned(),
        ));
    }

    let scale = dxf_unit_scale_to_mm(ins_units);
    if has_pts {
        let bbox = [
            round3(min_b[0] * scale),
            round3(min_b[1] * scale),
            round3(min_b[2] * scale),
            round3(max_b[0] * scale),
            round3(max_b[1] * scale),
            round3(max_b[2] * scale),
        ];
        let dims = [
            round2((max_b[0] - min_b[0]) * scale),
            round2((max_b[1] - min_b[1]) * scale),
            round2((max_b[2] - min_b[2]) * scale),
        ];
        ensure_finite_all(&bbox)?;
        ensure_finite_all(&dims)?;
        s.bbox = Some(bbox);
        s.dimensions_mm = Some(dims);
    }
    s.triangles = face_count;
    s.vertices = point_count;
    let mut layers: Vec<String> = layer_counts.keys().cloned().collect();
    layers.sort();
    for name in layers {
        let count = layer_counts.get(&name).copied().unwrap_or(0);
        s.parts.push(PartSummary {
            id: format!("layer-{name}"),
            name,
            triangles: count,
            ..PartSummary::default()
        });
    }
    s.manifold = Some(ManifoldReport {
        status: "not_applicable".to_owned(),
        checked: false,
        reason: "DXF CAD drawing / wireframe geometry.".to_owned(),
        ..ManifoldReport::default()
    });
    Ok(())
}
