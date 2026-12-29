//! Exchange, scan, voxel, skeletal, and proprietary-diagnostic format inspectors.

use crate::error::{FormatError, FormatResult};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

use quick_xml::Reader;
use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};
use regex::Regex;
use zip::ZipArchive;

use crate::MAX_INSPECT_FILE_BYTES;
use crate::companions::CompanionCollector;
use crate::mesh::{EdgeTracking, MeshAccum, Vec3, is_finite_vec3};
use crate::sanitize::{
    MAX_LINE_BYTES_1M, MAX_LINE_BYTES_4M, is_finite, read_capped_line_bytes,
    read_lossy_line_capped, safe_inspect_io_error,
};
use crate::threemf::{MAX_3MF_ENTRIES, MAX_DECOMPRESSED_3MF_BYTES, MAX_SINGLE_3MF_ENTRY_BYTES};
use crate::types::{CADMetadata, ManifoldReport, MaterialSummary, PartSummary, Summary};

const MAX_AMF_TRIANGLES: usize = 2_000_000;
const MAX_AMF_VERTICES: usize = 2_000_000;
const MAX_OFF_TRIANGLES: usize = 2_000_000;
const MAX_POINT_CLOUD_POINTS: usize = 2_000_000;

static RE_WRL_URL: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r#"(?i)url\s*\[?\s*"([^"]+)""#).ok());

fn read_bounded_zip_xml(path: &Path) -> FormatResult<Vec<u8>> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut magic = [0u8; 4];
    let n = file
        .read(&mut magic)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    file.seek(SeekFrom::Start(0))
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if n >= 2 && magic[0] == b'P' && magic[1] == b'K' {
        let mut archive = ZipArchive::new(file)
            .map_err(|_| FormatError::from("invalid AMF archive".to_owned()))?;
        if archive.is_empty() {
            return Err(FormatError::from("invalid AMF archive".to_owned()));
        }
        let count = archive.len();
        if count > MAX_3MF_ENTRIES {
            return Err(FormatError::from(
                "AMF archive exceeds entry limit".to_owned(),
            ));
        }
        for i in 0..count {
            let is_amf_or_xml = archive.name_for_index(i).is_some_and(|n| {
                Path::new(n).extension().is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("amf") || ext.eq_ignore_ascii_case("xml")
                })
            });
            if is_amf_or_xml || count == 1 {
                let entry = archive
                    .by_index(i)
                    .map_err(|_| FormatError::from("invalid AMF archive".to_owned()))?;
                let mut buf = Vec::new();
                entry
                    .take(MAX_SINGLE_3MF_ENTRY_BYTES + 1)
                    .read_to_end(&mut buf)
                    .map_err(|_| FormatError::from("invalid AMF archive".to_owned()))?;
                if (buf.len() as u64) > MAX_SINGLE_3MF_ENTRY_BYTES {
                    return Err(FormatError::from(
                        "AMF archive exceeds decompressed size budget".to_owned(),
                    ));
                }
                return Ok(buf);
            }
        }
        return Err(FormatError::from(
            "AMF archive contains no XML payload".to_owned(),
        ));
    }
    let mut buf = Vec::new();
    file.take(MAX_INSPECT_FILE_BYTES)
        .read_to_end(&mut buf)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    Ok(buf)
}

fn attr_local(e: &BytesStart<'_>, local: &str) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.local_name().as_ref().eq_ignore_ascii_case(local)
            && let Ok(v) = attr.normalized_value(XmlVersion::Explicit1_0)
        {
            return Some(v.into_owned());
        }
    }
    None
}

pub fn inspect_amf(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = read_bounded_zip_xml(path)?;
    let mut reader = Reader::from_reader(data.as_slice());
    let mut buf = Vec::new();
    let mut acc = MeshAccum::new(EdgeTracking::Enabled);
    let mut unit_scale = 1.0f64;
    let mut found_amf = false;
    let mut cur_verts: Vec<Vec3> = Vec::new();
    let mut cur_coord: Vec3 = [0.0; 3];
    let mut cur_tri: [Option<usize>; 3] = [None; 3];
    let mut in_verts = false;
    let mut in_coords = false;
    let mut in_tri = false;
    let mut in_vol = false;
    let mut tag_name = String::new();
    let mut part_idx = 0usize;
    let mut vol_tris = 0usize;

    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let local = e.local_name().as_ref().to_ascii_lowercase();
                tag_name.clone_from(&local);
                match local.as_str() {
                    "amf" => {
                        found_amf = true;
                        if let Some(unit) = attr_local(e, "unit") {
                            unit_scale = match unit.trim().to_ascii_lowercase().as_str() {
                                "meter" | "metre" => 1000.0,
                                "inch" => 25.4,
                                "foot" | "feet" => 304.8,
                                "micron" => 0.001,
                                _ => 1.0,
                            };
                        }
                    }
                    "mesh" => cur_verts.clear(),
                    "vertices" => in_verts = true,
                    "coordinates" if in_verts => {
                        in_coords = true;
                        cur_coord = [0.0; 3];
                    }
                    "volume" => {
                        in_vol = true;
                        vol_tris = 0;
                    }
                    "triangle" if in_vol => {
                        in_tri = true;
                        cur_tri = [None; 3];
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case("amf") {
                    found_amf = true;
                }
            }
            Ok(Event::End(ref e)) => {
                let local = e.local_name().as_ref().to_ascii_lowercase();
                match local.as_str() {
                    "vertices" => in_verts = false,
                    "coordinates" if in_coords => {
                        in_coords = false;
                        if !is_finite_vec3(cur_coord) {
                            return Err(FormatError::from(
                                "model contains non-finite vertex coordinates".to_owned(),
                            ));
                        }
                        if cur_verts.len() >= MAX_AMF_VERTICES {
                            return Err(FormatError::from(
                                "AMF geometry exceeds triangle budget".to_owned(),
                            ));
                        }
                        cur_verts.push([
                            cur_coord[0] * unit_scale,
                            cur_coord[1] * unit_scale,
                            cur_coord[2] * unit_scale,
                        ]);
                    }
                    "triangle" if in_tri => {
                        in_tri = false;
                        if let [Some(i0), Some(i1), Some(i2)] = cur_tri
                            && i0 < cur_verts.len()
                            && i1 < cur_verts.len()
                            && i2 < cur_verts.len()
                        {
                            if acc.triangles >= MAX_AMF_TRIANGLES {
                                return Err(FormatError::from(
                                    "AMF geometry exceeds triangle budget".to_owned(),
                                ));
                            }
                            acc.add_tri(cur_verts[i0], cur_verts[i1], cur_verts[i2])?;
                            vol_tris += 1;
                        }
                    }
                    "volume" if in_vol => {
                        in_vol = false;
                        if vol_tris > 0 {
                            s.parts.push(PartSummary {
                                id: format!("amf-{part_idx}"),
                                name: format!("Volume {}", part_idx + 1),
                                triangles: vol_tris,
                                ..PartSummary::default()
                            });
                            part_idx += 1;
                        }
                    }
                    _ => {}
                }
                tag_name.clear();
            }
            Ok(Event::Text(e)) => {
                let decoded = e.xml_content(XmlVersion::Explicit1_0);
                let txt = decoded.trim();
                if txt.is_empty() {
                    continue;
                }
                if in_coords {
                    let v = txt.parse::<f64>().map_err(|_| {
                        FormatError::from("model contains non-finite vertex coordinates".to_owned())
                    })?;
                    if !is_finite(v) {
                        return Err(FormatError::from(
                            "model contains non-finite vertex coordinates".to_owned(),
                        ));
                    }
                    match tag_name.as_str() {
                        "x" => cur_coord[0] = v,
                        "y" => cur_coord[1] = v,
                        "z" => cur_coord[2] = v,
                        _ => {}
                    }
                } else if in_tri && let Ok(v) = txt.parse::<usize>() {
                    match tag_name.as_str() {
                        "v1" => cur_tri[0] = Some(v),
                        "v2" => cur_tri[1] = Some(v),
                        "v3" => cur_tri[2] = Some(v),
                        _ => {}
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(FormatError::from("invalid AMF XML".to_owned())),
            _ => {}
        }
    }
    if !found_amf {
        return Err(FormatError::from("invalid AMF header".to_owned()));
    }
    if acc.triangles == 0 {
        return Err(FormatError::from(
            "AMF file contains no triangles".to_owned(),
        ));
    }
    s.vertices = acc.triangles * 3;
    acc.finalize_into(s)
}

pub fn inspect_off(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut raw_buf = Vec::new();
    let mut raw = String::new();
    let mut next_line = || -> FormatResult<Option<String>> {
        loop {
            let n = read_lossy_line_capped(&mut reader, &mut raw_buf, &mut raw, MAX_LINE_BYTES_4M)
                .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
            if n == 0 {
                return Ok(None);
            }
            let stripped = match raw.find('#') {
                Some(i) => &raw[..i],
                None => &raw,
            };
            let trimmed = stripped.trim();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed.to_owned()));
            }
        }
    };

    let first =
        next_line()?.ok_or_else(|| FormatError::from("invalid OFF file header".to_owned()))?;
    let fields: Vec<&str> = first.split_whitespace().collect();
    let hdr = fields.first().copied().unwrap_or("").to_ascii_uppercase();
    if !hdr.ends_with("OFF") {
        return Err(FormatError::from("invalid OFF file header".to_owned()));
    }
    if hdr.contains('C') {
        s.has_vertex_colors = true;
    }
    let counts: Vec<String> = if fields.len() >= 4 {
        fields[1..4].iter().map(|t| (*t).to_owned()).collect()
    } else {
        let line = next_line()?
            .ok_or_else(|| FormatError::from("OFF file missing vertex/face counts".to_owned()))?;
        line.split_whitespace().map(str::to_owned).collect()
    };
    if counts.len() < 2 {
        return Err(FormatError::from(
            "OFF file missing vertex/face counts".to_owned(),
        ));
    }
    let (Ok(n_verts), Ok(n_faces)) = (counts[0].parse::<usize>(), counts[1].parse::<usize>())
    else {
        return Err(FormatError::from("invalid OFF element counts".to_owned()));
    };
    if n_verts == 0 || n_verts > MAX_POINT_CLOUD_POINTS || n_faces > MAX_OFF_TRIANGLES {
        return Err(FormatError::from("invalid OFF element counts".to_owned()));
    }
    let mut verts = Vec::with_capacity(n_verts);
    for _ in 0..n_verts {
        let line = next_line()?
            .ok_or_else(|| FormatError::from("truncated OFF vertex section".to_owned()))?;
        let fs: Vec<&str> = line.split_whitespace().collect();
        if fs.len() < 3 {
            return Err(FormatError::from("invalid OFF vertex line".to_owned()));
        }
        let (Ok(x), Ok(y), Ok(z)) = (
            fs[0].parse::<f64>(),
            fs[1].parse::<f64>(),
            fs[2].parse::<f64>(),
        ) else {
            return Err(FormatError::from(
                "model contains non-finite vertex coordinates".to_owned(),
            ));
        };
        if !is_finite(x) || !is_finite(y) || !is_finite(z) {
            return Err(FormatError::from(
                "model contains non-finite vertex coordinates".to_owned(),
            ));
        }
        verts.push([x, y, z]);
    }
    let mut acc = MeshAccum::new(EdgeTracking::Enabled);
    for _ in 0..n_faces {
        let Some(line) = next_line()? else { break };
        let fs: Vec<&str> = line.split_whitespace().collect();
        if fs.len() < 4 {
            continue;
        }
        let Ok(k) = fs[0].parse::<usize>() else {
            continue;
        };
        if k < 3 || fs.len() - 1 < k {
            continue;
        }
        let Ok(i0) = fs[1].parse::<usize>() else {
            continue;
        };
        if i0 >= verts.len() {
            continue;
        }
        for j in 2..k {
            if let (Ok(ia), Ok(ib)) = (fs[j].parse::<usize>(), fs[j + 1].parse::<usize>())
                && ia < verts.len()
                && ib < verts.len()
            {
                if acc.triangles >= MAX_OFF_TRIANGLES {
                    return Err(FormatError::from(
                        "OFF geometry exceeds triangle budget".to_owned(),
                    ));
                }
                acc.add_tri(verts[i0], verts[ia], verts[ib])?;
            }
        }
    }
    s.vertices = verts.len();
    if acc.triangles == 0 {
        for v in verts {
            let _ = acc.expand(v);
        }
        s.point_cloud = true;
        return acc.finalize_into(s);
    }
    s.parts.push(PartSummary {
        id: "off-0".to_owned(),
        name: s.file_name.clone(),
        triangles: acc.triangles,
        ..PartSummary::default()
    });
    acc.finalize_into(s)
}

pub fn inspect_dae(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let prefix_len = data.len().min(4096);
    let head_lower = String::from_utf8_lossy(&data[..prefix_len]).to_ascii_lowercase();
    if !head_lower.contains("collada") {
        return Err(FormatError::from(
            "invalid COLLADA (.dae) file header".to_owned(),
        ));
    }
    let base_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let mut comp = CompanionCollector::new(base_dir);
    let mut mat_seen = HashSet::new();
    let mut geom_count = 0usize;
    let mut in_init_from = false;
    let mut reader = Reader::from_reader(data.as_slice());
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("geometry") {
                    geom_count += 1;
                } else if tag.eq_ignore_ascii_case("material") {
                    for attr in e.attributes().flatten() {
                        let k = attr.key.local_name();
                        if k.as_ref() == "name" || k.as_ref() == "id" {
                            if let Ok(v) = attr.normalized_value(XmlVersion::Explicit1_0) {
                                let mname = v.trim();
                                if !mname.is_empty() && mat_seen.insert(mname.to_owned()) {
                                    s.materials.push(MaterialSummary {
                                        name: mname.to_owned(),
                                        ..MaterialSummary::default()
                                    });
                                }
                            }
                            break;
                        }
                    }
                } else if tag.eq_ignore_ascii_case("init_from") {
                    in_init_from = true;
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("geometry") {
                    geom_count += 1;
                } else if tag.eq_ignore_ascii_case("material") {
                    for attr in e.attributes().flatten() {
                        let k = attr.key.local_name();
                        if k.as_ref() == "name" || k.as_ref() == "id" {
                            if let Ok(v) = attr.normalized_value(XmlVersion::Explicit1_0) {
                                let mname = v.trim();
                                if !mname.is_empty() && mat_seen.insert(mname.to_owned()) {
                                    s.materials.push(MaterialSummary {
                                        name: mname.to_owned(),
                                        ..MaterialSummary::default()
                                    });
                                }
                            }
                            break;
                        }
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case("init_from") {
                    in_init_from = false;
                }
            }
            Ok(Event::Text(e)) => {
                if in_init_from {
                    let txt = e.xml_content(XmlVersion::Explicit1_0);
                    let r = txt.trim();
                    if !r.is_empty() && !r.contains("://") {
                        let _ = comp.add(base_dir, r);
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(FormatError::from("invalid COLLADA XML".to_owned())),
            _ => {}
        }
    }
    s.companions = comp.list();
    s.verified_companions = comp.verified_list();
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "COLLADA".to_owned(),
        solid_count: geom_count,
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_kmz(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut archive =
        ZipArchive::new(file).map_err(|_| FormatError::from("invalid KMZ archive".to_owned()))?;
    if archive.is_empty() {
        return Err(FormatError::from("invalid KMZ archive".to_owned()));
    }
    if archive.len() > MAX_3MF_ENTRIES {
        return Err(FormatError::from(format!(
            "KMZ archive exceeds maximum entry count ({MAX_3MF_ENTRIES})"
        )));
    }
    let mut total_uncomp = 0u64;
    let mut found_dae = false;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|_| FormatError::from("invalid KMZ archive".to_owned()))?;
        let name = entry.name().to_owned();
        if name.starts_with('/') || name.contains("..") {
            return Err(FormatError::from("invalid KMZ archive".to_owned()));
        }
        let uncomp = entry.size();
        let comp = entry.compressed_size();
        if uncomp > MAX_SINGLE_3MF_ENTRY_BYTES || comp > MAX_SINGLE_3MF_ENTRY_BYTES {
            return Err(FormatError::from(
                "KMZ archive exceeds decompressed size budget".to_owned(),
            ));
        }
        total_uncomp = total_uncomp.saturating_add(uncomp.max(comp));
        if total_uncomp > MAX_DECOMPRESSED_3MF_BYTES {
            return Err(FormatError::from(
                "KMZ archive exceeds decompressed size budget".to_owned(),
            ));
        }
        if name.to_ascii_lowercase().ends_with(".dae") {
            let mut limited = (&mut entry).take(MAX_SINGLE_3MF_ENTRY_BYTES + 1);
            let n_read = std::io::copy(&mut limited, &mut std::io::sink())
                .map_err(|_| FormatError::from("invalid KMZ archive".to_owned()))?;
            if n_read > MAX_SINGLE_3MF_ENTRY_BYTES {
                return Err(FormatError::from(
                    "KMZ archive exceeds decompressed size budget".to_owned(),
                ));
            }
            found_dae = true;
        }
    }
    if !found_dae {
        return Err(FormatError::from(
            "KMZ archive contains no COLLADA model".to_owned(),
        ));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "KMZ (COLLADA)".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_wrl(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let head = String::from_utf8_lossy(&data[..data.len().min(256)]);
    if !head.to_ascii_uppercase().contains("#VRML") {
        return Err(FormatError::from(
            "invalid VRML (.wrl) header: expected #VRML V2.0".to_owned(),
        ));
    }
    let base_dir = path.parent().unwrap_or_else(|| Path::new("."));
    let mut comp = CompanionCollector::new(base_dir);
    let body = String::from_utf8_lossy(&data[..data.len().min(2 << 20)]);
    if let Some(re) = RE_WRL_URL.as_ref() {
        for cap in re.captures_iter(&body).take(64) {
            if let Some(m) = cap.get(1) {
                let r = m.as_str().trim();
                if !r.is_empty() && !r.contains("://") {
                    let _ = comp.add(base_dir, r);
                }
            }
        }
    }
    s.companions = comp.list();
    s.verified_companions = comp.verified_list();
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "VRML 2.0".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_x3d(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = Reader::from_reader(data.as_slice());
    let mut buf = Vec::new();
    let mut found_x3d = false;
    let mut shapes = 0usize;
    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e) | Event::Empty(ref e)) => {
                let name = e.local_name();
                if name.as_ref().eq_ignore_ascii_case("x3d") {
                    found_x3d = true;
                } else if name.as_ref().eq_ignore_ascii_case("shape") {
                    shapes += 1;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(FormatError::from("invalid X3D XML".to_owned())),
            _ => {}
        }
    }
    if !found_x3d {
        return Err(FormatError::from("invalid X3D header".to_owned()));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "X3D".to_owned(),
        solid_count: shapes,
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_fbx(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut buf = Vec::new();
    file.take(256)
        .read_to_end(&mut buf)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let is_binary = buf.starts_with(b"Kaydara FBX Binary  ");
    let text = String::from_utf8_lossy(&buf);
    let is_ascii = text.contains("FBXHeaderExtension") || text.trim_start().starts_with("; FBX");
    if !is_binary && !is_ascii {
        return Err(FormatError::from("invalid FBX header".to_owned()));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "FBX".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_3ds(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut hdr = [0u8; 6];
    file.read_exact(&mut hdr)
        .map_err(|_| FormatError::from("invalid 3DS header".to_owned()))?;
    if u16::from_le_bytes([hdr[0], hdr[1]]) != 0x4D4D {
        return Err(FormatError::from("invalid 3DS header".to_owned()));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "3D Studio (.3ds)".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_lwo(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut hdr = [0u8; 12];
    file.read_exact(&mut hdr)
        .map_err(|_| FormatError::from("invalid LightWave (.lwo) header".to_owned()))?;
    let sub = &hdr[8..12];
    if &hdr[0..4] != b"FORM" || !matches!(sub, b"LWO2" | b"LWOB" | b"LWO3") {
        return Err(FormatError::from(
            "invalid LightWave (.lwo) header".to_owned(),
        ));
    }
    let sub_str = String::from_utf8_lossy(sub);
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: format!("LightWave 3D ({sub_str})"),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_vtk(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut buf = Vec::new();
    file.take(256)
        .read_to_end(&mut buf)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    if !String::from_utf8_lossy(&buf)
        .to_ascii_lowercase()
        .contains("# vtk datafile")
    {
        return Err(FormatError::from("invalid VTK header".to_owned()));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "VTK Legacy".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_vox(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut hdr = [0u8; 8];
    file.read_exact(&mut hdr)
        .map_err(|_| FormatError::from("invalid MagicaVoxel (.vox) header".to_owned()))?;
    if &hdr[0..4] != b"VOX " {
        return Err(FormatError::from(
            "invalid MagicaVoxel (.vox) header".to_owned(),
        ));
    }
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "MagicaVoxel".to_owned(),
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_pcd(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut has_fields = false;
    let mut has_data = false;
    let mut points = 0usize;
    let mut raw = Vec::new();
    for _ in 0..64 {
        let bytes_read = read_capped_line_bytes(&mut reader, &mut raw, MAX_LINE_BYTES_1M)
            .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if bytes_read == 0 {
            break;
        }
        let line_owned = String::from_utf8_lossy(&raw);
        let line = line_owned.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 2 {
            continue;
        }
        match fields[0].to_ascii_uppercase().as_str() {
            "FIELDS" => {
                has_fields = true;
                for fn_name in &fields[1..] {
                    let low = fn_name.to_ascii_lowercase();
                    if low == "rgb" || low == "rgba" {
                        s.has_vertex_colors = true;
                    }
                }
            }
            "POINTS" => {
                if let Ok(v) = fields[1].parse::<usize>() {
                    points = v;
                }
            }
            "DATA" => {
                let mode = fields[1].to_ascii_lowercase();
                if matches!(mode.as_str(), "ascii" | "binary" | "binary_compressed") {
                    has_data = true;
                }
            }
            _ => {}
        }
        if has_data {
            break;
        }
    }
    if !has_fields || !has_data {
        return Err(FormatError::from("invalid PCD header".to_owned()));
    }
    s.point_cloud = true;
    s.vertices = points;
    s.provisional = true;
    s.manifold = Some(ManifoldReport {
        status: "inapplicable".to_owned(),
        checked: false,
        reason: "point_cloud".to_owned(),
        ..ManifoldReport::default()
    });
    Ok(())
}

pub fn inspect_point_cloud_text(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut acc = MeshAccum::new(EdgeTracking::Disabled);
    let mut count = 0usize;
    let mut first_line = true;
    let mut raw_buf = Vec::new();
    let mut raw = String::new();
    loop {
        let bytes_read =
            read_lossy_line_capped(&mut reader, &mut raw_buf, &mut raw, MAX_LINE_BYTES_1M)
                .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if bytes_read == 0 {
            break;
        }
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
            continue;
        }
        let replaced = line.replace(',', " ");
        let fields: Vec<&str> = replaced.split_whitespace().collect();
        if first_line && fields.len() == 1 && fields[0].parse::<i64>().is_ok() {
            first_line = false;
            continue;
        }
        first_line = false;
        if fields.len() < 3 {
            continue;
        }
        let (Ok(x), Ok(y), Ok(z)) = (
            fields[0].parse::<f64>(),
            fields[1].parse::<f64>(),
            fields[2].parse::<f64>(),
        ) else {
            if count == 0 {
                continue;
            }
            return Err(FormatError::from(
                "point cloud contains invalid coordinates".to_owned(),
            ));
        };
        if !is_finite(x) || !is_finite(y) || !is_finite(z) {
            return Err(FormatError::from(
                "model contains non-finite vertex coordinates".to_owned(),
            ));
        }
        count += 1;
        if count > MAX_POINT_CLOUD_POINTS {
            return Err(FormatError::from(
                "point cloud exceeds vertex budget".to_owned(),
            ));
        }
        acc.expand([x, y, z])?;
        if fields.len() >= 6 {
            s.has_vertex_colors = true;
        }
    }
    if count == 0 {
        return Err(FormatError::from(
            "point cloud contains no valid points".to_owned(),
        ));
    }
    s.point_cloud = true;
    s.vertices = count;
    s.parts.push(PartSummary {
        id: "pts-0".to_owned(),
        name: s.file_name.clone(),
        triangles: 0,
        ..PartSummary::default()
    });
    acc.finalize_into(s)
}

pub fn inspect_bvh(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut reader = BufReader::new(file);
    let mut has_hierarchy = false;
    let mut has_motion = false;
    let mut joints = 0usize;
    let mut raw_buf = Vec::new();
    let mut raw = String::new();
    loop {
        let bytes_read =
            read_lossy_line_capped(&mut reader, &mut raw_buf, &mut raw, MAX_LINE_BYTES_1M)
                .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
        if bytes_read == 0 {
            break;
        }
        let upper = raw.trim().to_ascii_uppercase();
        if upper == "HIERARCHY" {
            has_hierarchy = true;
        } else if upper.starts_with("ROOT ") || upper.starts_with("JOINT ") {
            joints += 1;
        } else if upper == "MOTION" {
            has_motion = true;
            break;
        }
    }
    if !has_hierarchy || !has_motion || joints == 0 {
        return Err(FormatError::from(
            "invalid BVH motion capture header".to_owned(),
        ));
    }
    s.animations = 1;
    s.provisional = true;
    s.cad = Some(CADMetadata {
        schema: "BVH Motion Capture".to_owned(),
        solid_count: joints,
        provisional: true,
        ..CADMetadata::default()
    });
    Ok(())
}

pub fn inspect_bazis_binary(path: &Path) -> FormatResult<()> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map_or_default(|e| format!(".{}", e.to_ascii_lowercase()));
    Err(FormatError::from(format!(
        "{ext} is a proprietary encrypted Bazis-Mebelshchik binary archive (Bazis-Soft does not publish an open specification). Export the project from Bazis-Mebelshchik as a Bazis Script (.js/.bscript), XML specification (.xml/.bxml), OBJ+MTL (.obj), COLLADA (.dae), VRML (.wrl), DXF (.dxf), or STEP (.step) to inspect geometry, materials, edge banding, and cutlists in Caliper"
    )))
}
