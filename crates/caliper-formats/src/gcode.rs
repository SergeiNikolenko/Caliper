//! G-code toolpath and slicer metadata inspector.

use crate::error::{FormatError, FormatResult};
use std::collections::BTreeMap;
use std::f64::consts::PI;
use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use crate::mesh::MATERIAL_DENSITIES;
use crate::sanitize::{
    MAX_LINE_BYTES_4M, ensure_finite_all, is_finite, read_capped_line_bytes, round2, round3,
    safe_inspect_io_error,
};
use crate::types::{FilamentInfo, GcodeFeatureStat, ManifoldReport, PrintMetadata, Summary};

pub const MAX_BED_EXTENT_MM: f64 = 2000.0;

fn parse_duration_comment(raw: &str) -> i32 {
    let s = raw.trim();
    if s.is_empty() {
        return 0;
    }
    if let Ok(sec) = s.parse::<i32>()
        && sec > 0
    {
        return sec;
    }
    let mut total = 0i32;
    let cleaned = s.replace(',', " ");
    for tok in cleaned.split_whitespace() {
        let bytes = tok.as_bytes();
        if bytes.len() < 2 {
            continue;
        }
        let mult = match bytes[bytes.len() - 1] {
            b'd' | b'D' => 86_400,
            b'h' | b'H' => 3_600,
            b'm' | b'M' => 60,
            b's' | b'S' => 1,
            _ => continue,
        };
        let Ok(val) = tok[..tok.len() - 1].parse::<i32>() else {
            continue;
        };
        if val < 0 {
            continue;
        }
        total = total.saturating_add(val.saturating_mul(mult));
    }
    total
}

fn split_comment_list(raw: &str) -> Vec<String> {
    let sep = if raw.contains(';') && !raw.contains(',') {
        ';'
    } else {
        ','
    };
    raw.split(sep)
        .map(|part| {
            part.trim()
                .trim_matches(|c| c == '"' || c == '\'')
                .to_owned()
        })
        .filter(|p| !p.is_empty())
        .collect()
}

#[must_use]
pub fn normalize_bed_type(raw: &str) -> String {
    let s = raw.trim().trim_matches(|c| c == '"' || c == '\'');
    match s.to_ascii_lowercase().as_str() {
        "textured_plate" | "textured pei plate" => "Textured PEI Plate".to_owned(),
        "hot_plate"
        | "high temp plate"
        | "smooth pei plate"
        | "smooth pei plate / high temp plate" => "Smooth PEI / High Temp Plate".to_owned(),
        "cool_plate" | "cool plate" => "Cool Plate".to_owned(),
        "eng_plate" | "engineering plate" => "Engineering Plate".to_owned(),
        "supertack_plate" | "cool plate supertack" => "Cool Plate SuperTack".to_owned(),
        _ => s.to_owned(),
    }
}

fn is_gcode_param_letter(b: u8) -> bool {
    matches!(
        b,
        b'X' | b'Y'
            | b'Z'
            | b'E'
            | b'F'
            | b'I'
            | b'J'
            | b'K'
            | b'P'
            | b'R'
            | b'S'
            | b'T'
            | b'A'
            | b'B'
            | b'C'
            | b'U'
            | b'V'
            | b'W'
    )
}

#[inline]
fn needs_compacted_expansion(code_part: &str) -> bool {
    let cb = code_part.as_bytes();
    if cb.len() < 3 {
        return false;
    }
    if !matches!(cb[0], b'G' | b'g' | b'M' | b'm' | b'T' | b't') || !cb[1].is_ascii_digit() {
        return false;
    }
    if cb.len() >= 4
        && matches!(cb[0], b'M' | b'm')
        && cb[1] == b'1'
        && cb[2] == b'1'
        && matches!(cb[3], b'7' | b'8')
    {
        return false;
    }
    for i in 2..cb.len() {
        if is_gcode_param_letter(cb[i]) {
            let prev = cb[i - 1];
            if prev.is_ascii_digit() || prev == b'.' {
                return true;
            }
        }
    }
    false
}

fn expand_compacted_into(code_part: &str, out: &mut String) {
    out.clear();
    let cb = code_part.as_bytes();
    out.reserve(cb.len() + 8);
    let mut last = 0usize;
    for i in 2..cb.len() {
        if is_gcode_param_letter(cb[i]) {
            let prev = cb[i - 1];
            if prev.is_ascii_digit() || prev == b'.' {
                out.push_str(&code_part[last..i]);
                out.push(' ');
                last = i;
            }
        }
    }
    out.push_str(&code_part[last..]);
}

#[must_use]
pub fn expand_compacted_gcode_line(line: &str) -> String {
    let (code_part, comment_part) = match line.find(';') {
        Some(semi) => (&line[..semi], &line[semi..]),
        None => (line, ""),
    };
    if !needs_compacted_expansion(code_part) {
        return line.to_owned();
    }
    let mut out = String::with_capacity(line.len() + 8);
    expand_compacted_into(code_part, &mut out);
    out.push_str(comment_part);
    out
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum GcodeCmd {
    G0,
    G123,
    G90,
    G91,
    G92,
    M82,
    M83,
    NozzleTemp,
    BedTemp,
    Other,
}

#[inline]
fn classify_gcode_cmd(tok: &str) -> GcodeCmd {
    let b = tok.as_bytes();
    match b.len() {
        2 => match (b[0].to_ascii_uppercase(), b[1]) {
            (b'G', b'0') => GcodeCmd::G0,
            (b'G', b'1' | b'2' | b'3') => GcodeCmd::G123,
            _ => GcodeCmd::Other,
        },
        3 => match (b[0].to_ascii_uppercase(), b[1], b[2]) {
            (b'G', b'9', b'0') => GcodeCmd::G90,
            (b'G', b'9', b'1') => GcodeCmd::G91,
            (b'G', b'9', b'2') => GcodeCmd::G92,
            (b'M', b'8', b'2') => GcodeCmd::M82,
            (b'M', b'8', b'3') => GcodeCmd::M83,
            _ => GcodeCmd::Other,
        },
        4 => match (b[0].to_ascii_uppercase(), b[1], b[2], b[3]) {
            (b'M', b'1', b'0', b'4' | b'9') => GcodeCmd::NozzleTemp,
            (b'M', b'1', b'4' | b'9', b'0') => GcodeCmd::BedTemp,
            _ => GcodeCmd::Other,
        },
        _ => GcodeCmd::Other,
    }
}

#[must_use]
pub fn parse_printable_area(entries: &[String]) -> Option<[f64; 2]> {
    let mut min_x = f64::INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut max_y = f64::NEG_INFINITY;
    let mut count = 0usize;
    for entry in entries {
        let lower = entry.trim().to_ascii_lowercase();
        let mut parts = lower.split('x');
        let (Some(sx), Some(sy), None) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let (Ok(x), Ok(y)) = (sx.trim().parse::<f64>(), sy.trim().parse::<f64>()) else {
            continue;
        };
        if !is_finite(x) || !is_finite(y) {
            continue;
        }
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
        count += 1;
    }
    if count < 2 || max_x <= min_x || max_y <= min_y {
        return None;
    }
    let dx = round2(max_x - min_x);
    let dy = round2(max_y - min_y);
    if dx <= 0.0 || dy <= 0.0 || dx > MAX_BED_EXTENT_MM || dy > MAX_BED_EXTENT_MM {
        return None;
    }
    Some([dx, dy])
}

fn parse_floats(raw: &str) -> Vec<f64> {
    split_comment_list(raw)
        .into_iter()
        .filter_map(|tok| {
            let trimmed = tok.strip_suffix('%').unwrap_or(&tok);
            trimmed.parse::<f64>().ok().filter(|&v| is_finite(v))
        })
        .collect()
}

fn lookup_material_density(mat_type: &str) -> f64 {
    let upper = mat_type.to_ascii_uppercase();
    for &(name, density) in MATERIAL_DENSITIES {
        if name == upper {
            return density;
        }
    }
    1.24
}

pub fn inspect_gcode(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    inspect_gcode_reader(file, s)
}

pub fn inspect_gcode_reader(reader: impl Read, s: &mut Summary) -> FormatResult<()> {
    let mut meta = PrintMetadata::default();
    let mut buf_reader = BufReader::with_capacity(64 * 1024, reader);
    let mut raw_bytes = Vec::with_capacity(256);

    let mut rel_xyz = false;
    let mut rel_e = false;
    let mut cur_x = 0.0f64;
    let mut cur_y = 0.0f64;
    let mut cur_z = 0.0f64;
    let mut cur_e = 0.0f64;
    let mut min_b = [f64::INFINITY; 3];
    let mut max_b = [f64::NEG_INFINITY; 3];
    let mut has_extrusion = false;
    let mut cur_feature = "Outer wall".to_owned();
    let mut cur_feat_segs = 0usize;
    let mut cur_feat_ext = 0.0f64;
    let mut features: BTreeMap<String, (usize, f64)> = BTreeMap::new();
    let mut expand_buf = String::with_capacity(128);
    let mut total_segments = 0usize;
    let mut total_extrude_mm = 0.0f64;
    let mut layer_changes = 0i32;
    let mut fil_types: Vec<String> = Vec::new();
    let mut fil_colors: Vec<String> = Vec::new();
    let mut fil_grams: Vec<f64> = Vec::new();
    let mut fil_meters: Vec<f64> = Vec::new();
    let mut fil_cm3: Vec<f64> = Vec::new();
    let mut valid_gcode_commands = 0usize;

    loop {
        let n = read_capped_line_bytes(&mut buf_reader, &mut raw_bytes, MAX_LINE_BYTES_4M)
            .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if n == 0 {
            break;
        }
        let line_cow = match std::str::from_utf8(&raw_bytes) {
            Ok(s) => std::borrow::Cow::Borrowed(s),
            Err(_) => String::from_utf8_lossy(&raw_bytes),
        };
        let line = line_cow.trim_ascii();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix(';') {
            let c = rest.trim();
            if let Some(feat) = c
                .strip_prefix("FEATURE:")
                .or_else(|| c.strip_prefix("TYPE:"))
            {
                let next_feat = feat.trim();
                if next_feat != cur_feature {
                    if cur_feat_segs > 0 {
                        let e = features.entry(cur_feature.clone()).or_insert((0, 0.0));
                        e.0 += cur_feat_segs;
                        e.1 += cur_feat_ext;
                        cur_feat_segs = 0;
                        cur_feat_ext = 0.0;
                    }
                    next_feat.clone_into(&mut cur_feature);
                }
                continue;
            }
            if c.starts_with("LAYER_CHANGE")
                || c.starts_with("LAYER:")
                || c.starts_with("CHANGE_LAYER")
            {
                layer_changes += 1;
                continue;
            }
            if meta.slicer.is_empty() {
                let low = c.to_ascii_lowercase();
                if low.contains("bambustudio")
                    || low.contains("orcaslicer")
                    || low.contains("prusaslicer")
                    || low.contains("cura")
                {
                    c.clone_into(&mut meta.slicer);
                }
            }
            let (key, val) = if let Some(eq) = c.find('=')
                && eq > 0
            {
                (c[..eq].trim().to_ascii_lowercase(), c[eq + 1..].trim())
            } else if let Some(col) = c.find(':')
                && col > 0
            {
                (c[..col].trim().to_ascii_lowercase(), c[col + 1..].trim())
            } else {
                (String::new(), "")
            };
            match key.as_str() {
                "total layer number" | "layer_count" => {
                    if let Some(tok) = val.split_whitespace().next()
                        && let Ok(n) = tok.parse::<i32>()
                        && n > 0
                    {
                        meta.layer_count = n;
                    }
                }
                "total estimated time"
                | "estimated printing time (normal mode)"
                | "model printing time" => {
                    let sec = parse_duration_comment(val);
                    if sec > 0 && meta.estimated_time_sec == 0 {
                        meta.estimated_time_sec = sec;
                    }
                }
                "printer_model" | "printer_settings_id" => {
                    if meta.printer_model.is_empty() && !val.is_empty() {
                        val.trim_matches('"').clone_into(&mut meta.printer_model);
                    }
                }
                "curr_bed_type" | "bed_type" => {
                    if !val.is_empty() {
                        meta.bed_type = normalize_bed_type(val);
                    }
                }
                "nozzle_diameter" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.nozzle_diameter_mm = v;
                    }
                }
                "layer_height" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.layer_height_mm = v;
                    }
                }
                "initial_layer_print_height" | "first_layer_height" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.first_layer_height_mm = v;
                    }
                }
                "sparse_infill_density" | "fill_density" => {
                    if !val.is_empty() {
                        val.clone_into(&mut meta.infill_density);
                    }
                }
                "sparse_infill_pattern" | "fill_pattern" => {
                    if !val.is_empty() {
                        val.clone_into(&mut meta.infill_pattern);
                    }
                }
                "wall_loops" | "perimeters" => {
                    if let Ok(n) = val.trim().parse::<i32>()
                        && n > 0
                    {
                        meta.wall_loops = n;
                    }
                }
                "top_shell_layers" | "top_solid_layers" => {
                    if let Ok(n) = val.trim().parse::<i32>()
                        && n >= 0
                    {
                        meta.top_shell_layers = n;
                    }
                }
                "bottom_shell_layers" | "bottom_solid_layers" => {
                    if let Ok(n) = val.trim().parse::<i32>()
                        && n >= 0
                    {
                        meta.bottom_shell_layers = n;
                    }
                }
                "enable_support" | "support_material" => {
                    meta.support_enabled = val == "1" || val.eq_ignore_ascii_case("true");
                }
                "support_type" => val.clone_into(&mut meta.support_type),
                "brim_type" => val.clone_into(&mut meta.brim_type),
                "brim_width" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.brim_width_mm = v;
                    }
                }
                "nozzle_temperature" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.nozzle_temp_c = v;
                    }
                }
                "nozzle_temperature_initial_layer" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                    {
                        meta.nozzle_temp_initial_c = v;
                    }
                }
                "bed_temperature" | "textured_plate_temp" | "hot_plate_temp" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                        && meta.bed_temp_c == 0.0
                    {
                        meta.bed_temp_c = v;
                    }
                }
                "bed_temperature_initial_layer"
                | "textured_plate_temp_initial_layer"
                | "hot_plate_temp_initial_layer" => {
                    if let Some(&v) = parse_floats(val).first()
                        && v > 0.0
                        && meta.bed_temp_initial_c == 0.0
                    {
                        meta.bed_temp_initial_c = v;
                    }
                }
                "filament_type" => fil_types = split_comment_list(val),
                "filament_colour" | "extruder_colour" => {
                    if fil_colors.is_empty() {
                        fil_colors = split_comment_list(val);
                    }
                }
                "filament used [g]" | "total filament weight [g]" => fil_grams = parse_floats(val),
                "filament used [m]" | "total filament length [m]" => fil_meters = parse_floats(val),
                "filament used [mm]" | "total filament length [mm]" => {
                    for v in parse_floats(val) {
                        fil_meters.push(round2(v / 1000.0));
                    }
                }
                "filament used [cm3]"
                | "total filament volume [cm3]"
                | "total filament volume [cm^3]" => {
                    fil_cm3 = parse_floats(val);
                }
                "printable_area" => {
                    let list = split_comment_list(val);
                    if let Some(bed) = parse_printable_area(&list) {
                        match &mut meta.bed_size_mm {
                            Some(bs) => {
                                bs[0] = bed[0];
                                bs[1] = bed[1];
                            }
                            None => meta.bed_size_mm = Some([bed[0], bed[1], 180.0]),
                        }
                    }
                }
                "printable_height" => {
                    if let Some(&h) = parse_floats(val).first()
                        && h > 0.0
                        && h <= MAX_BED_EXTENT_MM
                    {
                        match &mut meta.bed_size_mm {
                            Some(bs) => bs[2] = h,
                            None => meta.bed_size_mm = Some([220.0, 220.0, h]),
                        }
                    }
                }
                _ => {}
            }
            continue;
        }

        let code_only = match memchr::memchr(b';', line.as_bytes()) {
            Some(idx) => line[..idx].trim_ascii(),
            None => line,
        };
        if code_only.is_empty() {
            continue;
        }
        let code_str = if needs_compacted_expansion(code_only) {
            expand_compacted_into(code_only, &mut expand_buf);
            expand_buf.as_str()
        } else {
            code_only
        };
        let mut parts = code_str.split_ascii_whitespace();
        let Some(cmd_tok) = parts.next() else {
            continue;
        };
        let cmd = classify_gcode_cmd(cmd_tok);
        match cmd {
            GcodeCmd::G0 | GcodeCmd::G123 => {
                valid_gcode_commands += 1;
                let mut nx = cur_x;
                let mut ny = cur_y;
                let mut nz = cur_z;
                let mut has_move = false;
                let mut delta_e = 0.0f64;
                for tok in parts {
                    let tb = tok.as_bytes();
                    if tb.len() < 2 {
                        continue;
                    }
                    let axis = tb[0];
                    if !matches!(axis, b'X' | b'x' | b'Y' | b'y' | b'Z' | b'z' | b'E' | b'e') {
                        continue;
                    }
                    let Ok(v) = tok[1..].parse::<f64>() else {
                        continue;
                    };
                    if !is_finite(v) {
                        continue;
                    }
                    match axis {
                        b'X' | b'x' => {
                            nx = if rel_xyz { cur_x + v } else { v };
                            has_move = true;
                        }
                        b'Y' | b'y' => {
                            ny = if rel_xyz { cur_y + v } else { v };
                            has_move = true;
                        }
                        b'Z' | b'z' => {
                            nz = if rel_xyz { cur_z + v } else { v };
                            has_move = true;
                        }
                        b'E' | b'e' => {
                            if rel_e {
                                delta_e = v;
                                cur_e += v;
                            } else {
                                delta_e = v - cur_e;
                                cur_e = v;
                            }
                        }
                        _ => {}
                    }
                }
                if has_move && delta_e > 0.0 && cmd == GcodeCmd::G123 {
                    has_extrusion = true;
                    total_segments += 1;
                    total_extrude_mm += delta_e;
                    cur_feat_segs += 1;
                    cur_feat_ext += delta_e;
                    min_b[0] = min_b[0].min(cur_x).min(nx);
                    min_b[1] = min_b[1].min(cur_y).min(ny);
                    min_b[2] = min_b[2].min(cur_z).min(nz);
                    max_b[0] = max_b[0].max(cur_x).max(nx);
                    max_b[1] = max_b[1].max(cur_y).max(ny);
                    max_b[2] = max_b[2].max(cur_z).max(nz);
                }
                cur_x = nx;
                cur_y = ny;
                cur_z = nz;
            }
            GcodeCmd::G90 => {
                rel_xyz = false;
                valid_gcode_commands += 1;
            }
            GcodeCmd::G91 => {
                rel_xyz = true;
                valid_gcode_commands += 1;
            }
            GcodeCmd::M82 => {
                rel_e = false;
                valid_gcode_commands += 1;
            }
            GcodeCmd::M83 => {
                rel_e = true;
                valid_gcode_commands += 1;
            }
            GcodeCmd::G92 => {
                valid_gcode_commands += 1;
                for tok in parts {
                    let tb = tok.as_bytes();
                    if tb.len() < 2 {
                        continue;
                    }
                    let axis = tb[0];
                    if !matches!(axis, b'E' | b'e' | b'X' | b'x' | b'Y' | b'y' | b'Z' | b'z') {
                        continue;
                    }
                    let Ok(v) = tok[1..].parse::<f64>() else {
                        continue;
                    };
                    if !is_finite(v) {
                        continue;
                    }
                    match axis {
                        b'E' | b'e' => cur_e = v,
                        b'X' | b'x' => cur_x = v,
                        b'Y' | b'y' => cur_y = v,
                        b'Z' | b'z' => cur_z = v,
                        _ => {}
                    }
                }
            }
            GcodeCmd::NozzleTemp => {
                valid_gcode_commands += 1;
                for tok in parts {
                    if tok.len() > 1
                        && matches!(tok.as_bytes()[0], b'S' | b's')
                        && let Ok(v) = tok[1..].parse::<f64>()
                        && v > 0.0
                        && is_finite(v)
                    {
                        if meta.nozzle_temp_initial_c == 0.0 {
                            meta.nozzle_temp_initial_c = v;
                        }
                        if meta.nozzle_temp_c == 0.0 {
                            meta.nozzle_temp_c = v;
                        }
                    }
                }
            }
            GcodeCmd::BedTemp => {
                valid_gcode_commands += 1;
                for tok in parts {
                    if tok.len() > 1
                        && matches!(tok.as_bytes()[0], b'S' | b's')
                        && let Ok(v) = tok[1..].parse::<f64>()
                        && v > 0.0
                        && is_finite(v)
                    {
                        if meta.bed_temp_initial_c == 0.0 {
                            meta.bed_temp_initial_c = v;
                        }
                        if meta.bed_temp_c == 0.0 {
                            meta.bed_temp_c = v;
                        }
                    }
                }
            }
            GcodeCmd::Other => {}
        }
    }
    if cur_feat_segs > 0 {
        let e = features.entry(cur_feature).or_insert((0, 0.0));
        e.0 += cur_feat_segs;
        e.1 += cur_feat_ext;
    }

    if valid_gcode_commands == 0 {
        return Err(FormatError::from(
            "file does not contain valid G-code commands".to_owned(),
        ));
    }
    if meta.layer_count == 0 && layer_changes > 0 {
        meta.layer_count = layer_changes;
    }

    let mut n_fil = fil_types
        .len()
        .max(fil_colors.len())
        .max(fil_grams.len())
        .max(fil_meters.len())
        .max(fil_cm3.len());
    if n_fil == 0 && total_extrude_mm > 0.0 {
        n_fil = 1;
    }
    for i in 0..n_fil {
        let mut fi = FilamentInfo {
            id: (i + 1) as i32,
            filament_type: "PLA".to_owned(),
            color: "#E57A1F".to_owned(),
            ..FilamentInfo::default()
        };
        if let Some(ft) = fil_types.get(i)
            && !ft.is_empty()
        {
            fi.filament_type.clone_from(ft);
        }
        if let Some(col) = fil_colors.get(i)
            && !col.is_empty()
        {
            fi.color.clone_from(col);
        }
        if let Some(&g) = fil_grams.get(i) {
            fi.used_g = round2(g);
        }
        if let Some(&m) = fil_meters.get(i) {
            fi.used_m = round2(m);
        }
        if let Some(&cm3) = fil_cm3.get(i) {
            fi.used_cm3 = round2(cm3);
        }
        if fi.used_m == 0.0 && i == 0 && total_extrude_mm > 0.0 {
            fi.used_m = round2(total_extrude_mm / 1000.0);
        }
        if fi.used_m > 0.0 && fi.used_cm3 > fi.used_m * 100.0 {
            fi.used_cm3 = round2(fi.used_cm3 / 1000.0);
        }
        if fi.used_cm3 == 0.0 && fi.used_m > 0.0 {
            fi.used_cm3 = round2(fi.used_m * 100.0 * PI * 0.0875 * 0.0875);
        }
        if fi.used_g == 0.0 && fi.used_cm3 > 0.0 {
            let dens = lookup_material_density(&fi.filament_type);
            fi.used_g = round2(fi.used_cm3 * dens);
        }
        meta.estimated_weight_g = round2(meta.estimated_weight_g + fi.used_g);
        meta.total_filament_m = round2(meta.total_filament_m + fi.used_m);
        meta.total_filament_cm3 = round2(meta.total_filament_cm3 + fi.used_cm3);
        meta.filaments.push(fi);
    }

    for (name, (segments, ext)) in features {
        meta.features.push(GcodeFeatureStat {
            name,
            segments,
            extrusion_mm: round2(ext),
        });
    }

    if has_extrusion {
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
        ensure_finite_all(&bbox)?;
        ensure_finite_all(&dims)?;
        s.bbox = Some(bbox);
        s.dimensions_mm = Some(dims);
    }
    s.vertices = total_segments * 2;
    s.manifold = Some(ManifoldReport {
        status: "not_applicable".to_owned(),
        checked: false,
        reason: format!(
            "Sliced G-code toolpath ({} layers, {total_segments} segments).",
            meta.layer_count
        ),
        ..ManifoldReport::default()
    });
    s.print = Some(meta);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_compacted_preserves_utf8() {
        let expanded = expand_compacted_gcode_line("G1X10Я20Y30 ; тест");
        assert_eq!(expanded, "G1 X10Я20 Y30 ; тест");
    }

    #[test]
    fn parse_duration_handles_non_ascii_units() {
        assert_eq!(parse_duration_comment("2ч 30мин"), 0);
        assert_eq!(parse_duration_comment("2ч 1h 5m 10s"), 3_910);
    }
}
