//! 3MF ZIP archive, component graph, and slicer multi-plate metadata inspector.

use crate::error::{FormatError, FormatResult};
use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use quick_xml::Reader;
use quick_xml::XmlVersion;
use quick_xml::events::{BytesStart, Event};
use serde::Deserialize;
use serde_json::Value;
use zip::ZipArchive;

use crate::gcode::{MAX_BED_EXTENT_MM, normalize_bed_type, parse_printable_area};
use crate::mesh::{EdgeTracking, MeshAccum, Vec3};
use crate::sanitize::{is_finite, round2};
use crate::types::{FilamentInfo, PartSummary, PlateSummary, Summary, ThreeMFMetadata};

pub const MAX_DECOMPRESSED_3MF_BYTES: u64 = 128 << 20;
pub const MAX_SINGLE_3MF_ENTRY_BYTES: u64 = 64 << 20;
pub const MAX_3MF_ENTRIES: usize = 1024;
const MAX_3MF_DEPTH: usize = 12;
const MAX_3MF_INSTANCES: usize = 4096;
const MAX_3MF_TRIANGLES: usize = 2_000_000;

type Mat3x4 = [f64; 12];

fn identity_3x4() -> Mat3x4 {
    [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0]
}

fn parse_transform_3mf(raw: &str, unit_scale: f64) -> FormatResult<Mat3x4> {
    if raw.trim().is_empty() {
        return Ok(identity_3x4());
    }
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() != 12 {
        return Err(FormatError::from("invalid 3MF transform matrix".to_owned()));
    }
    let mut m = [0.0f64; 12];
    for (i, tok) in parts.iter().enumerate() {
        let v = tok.parse::<f64>().map_err(|_| {
            FormatError::from("invalid or non-finite 3MF transform matrix".to_owned())
        })?;
        if !is_finite(v) {
            return Err(FormatError::from(
                "invalid or non-finite 3MF transform matrix".to_owned(),
            ));
        }
        m[i] = v;
    }
    m[9] *= unit_scale;
    m[10] *= unit_scale;
    m[11] *= unit_scale;
    Ok(m)
}

fn mul_3x4(parent: Mat3x4, child: Mat3x4) -> Mat3x4 {
    let mut r = [0.0f64; 12];
    for row in 0..3 {
        let (c0, c1, c2) = (child[row * 3], child[row * 3 + 1], child[row * 3 + 2]);
        r[row * 3] = c0 * parent[0] + c1 * parent[3] + c2 * parent[6];
        r[row * 3 + 1] = c0 * parent[1] + c1 * parent[4] + c2 * parent[7];
        r[row * 3 + 2] = c0 * parent[2] + c1 * parent[5] + c2 * parent[8];
    }
    let (tx, ty, tz) = (child[9], child[10], child[11]);
    r[9] = tx * parent[0] + ty * parent[3] + tz * parent[6] + parent[9];
    r[10] = tx * parent[1] + ty * parent[4] + tz * parent[7] + parent[10];
    r[11] = tx * parent[2] + ty * parent[5] + tz * parent[8] + parent[11];
    r
}

fn apply_3x4(m: Mat3x4, v: Vec3) -> Vec3 {
    [
        v[0] * m[0] + v[1] * m[3] + v[2] * m[6] + m[9],
        v[0] * m[1] + v[1] * m[4] + v[2] * m[7] + m[10],
        v[0] * m[2] + v[1] * m[5] + v[2] * m[8] + m[11],
    ]
}

fn unit_scale_to_mm(unit: &str) -> f64 {
    match unit.trim().to_ascii_lowercase().as_str() {
        "micron" => 0.001,
        "centimeter" => 10.0,
        "meter" => 1000.0,
        "inch" => 25.4,
        "foot" => 304.8,
        _ => 1.0,
    }
}

fn printer_model_name(id: &str) -> &str {
    match id {
        "N1" => "Bambu Lab A1 mini",
        "N2S" => "Bambu Lab A1",
        "C11" => "Bambu Lab P1P",
        "C12" => "Bambu Lab P1S",
        "BL-P001" => "Bambu Lab X1 Carbon",
        "BL-P002" => "Bambu Lab X1",
        "C13" => "Bambu Lab X1E",
        "O1D" => "Bambu Lab H2D",
        _ => id,
    }
}

#[derive(Default)]
struct Xml3mfModel {
    unit: String,
    application: String,
    objects: Vec<Xml3mfObject>,
    build_items: Vec<Xml3mfBuildItem>,
}

struct Xml3mfBuildItem {
    object_id: String,
    transform: String,
}

struct Xml3mfComponent {
    object_id: String,
    transform: String,
    path: String,
}

#[derive(Default)]
struct Xml3mfMesh {
    vertices: Vec<[f64; 3]>,
    triangles: Vec<[usize; 3]>,
}

struct Xml3mfObject {
    id: String,
    name: String,
    mesh: Option<Xml3mfMesh>,
    components: Vec<Xml3mfComponent>,
}

fn attr_local_value(e: &BytesStart<'_>, local: &str) -> Option<String> {
    for attr in e.attributes().flatten() {
        if attr.key.local_name().as_ref().eq_ignore_ascii_case(local)
            && let Ok(val) = attr.normalized_value(XmlVersion::Explicit1_0)
        {
            return Some(val.into_owned());
        }
    }
    None
}

fn parse_3mf_model_xml(data: &[u8]) -> FormatResult<Xml3mfModel> {
    let mut reader = Reader::from_reader(data);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut model = Xml3mfModel::default();
    let mut in_app_meta = false;
    let mut cur_obj: Option<Xml3mfObject> = None;
    let mut in_mesh = false;
    let mut in_build = false;

    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("model") {
                    if let Some(u) = attr_local_value(e, "unit") {
                        model.unit = u;
                    }
                } else if tag.eq_ignore_ascii_case("metadata") {
                    if cur_obj.is_none()
                        && attr_local_value(e, "name").as_deref() == Some("Application")
                    {
                        in_app_meta = true;
                    }
                } else if tag.eq_ignore_ascii_case("object") {
                    cur_obj = Some(Xml3mfObject {
                        id: attr_local_value(e, "id").unwrap_or_default(),
                        name: attr_local_value(e, "name").unwrap_or_default(),
                        mesh: None,
                        components: Vec::new(),
                    });
                } else if tag.eq_ignore_ascii_case("mesh") {
                    if let Some(obj) = cur_obj.as_mut() {
                        obj.mesh = Some(Xml3mfMesh::default());
                        in_mesh = true;
                    }
                } else if tag.eq_ignore_ascii_case("vertex") && in_mesh {
                    push_vertex(e, &mut cur_obj)?;
                } else if tag.eq_ignore_ascii_case("triangle") && in_mesh {
                    push_triangle(e, &mut cur_obj);
                } else if tag.eq_ignore_ascii_case("component") {
                    if let Some(obj) = cur_obj.as_mut() {
                        obj.components.push(Xml3mfComponent {
                            object_id: attr_local_value(e, "objectid").unwrap_or_default(),
                            transform: attr_local_value(e, "transform").unwrap_or_default(),
                            path: attr_local_value(e, "path").unwrap_or_default(),
                        });
                    }
                } else if tag.eq_ignore_ascii_case("build") {
                    in_build = true;
                } else if tag.eq_ignore_ascii_case("item") && in_build {
                    model.build_items.push(Xml3mfBuildItem {
                        object_id: attr_local_value(e, "objectid").unwrap_or_default(),
                        transform: attr_local_value(e, "transform").unwrap_or_default(),
                    });
                }
            }
            Ok(Event::Empty(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("vertex") && in_mesh {
                    push_vertex(e, &mut cur_obj)?;
                } else if tag.eq_ignore_ascii_case("triangle") && in_mesh {
                    push_triangle(e, &mut cur_obj);
                } else if tag.eq_ignore_ascii_case("component") {
                    if let Some(obj) = cur_obj.as_mut() {
                        obj.components.push(Xml3mfComponent {
                            object_id: attr_local_value(e, "objectid").unwrap_or_default(),
                            transform: attr_local_value(e, "transform").unwrap_or_default(),
                            path: attr_local_value(e, "path").unwrap_or_default(),
                        });
                    }
                } else if tag.eq_ignore_ascii_case("item") && in_build {
                    model.build_items.push(Xml3mfBuildItem {
                        object_id: attr_local_value(e, "objectid").unwrap_or_default(),
                        transform: attr_local_value(e, "transform").unwrap_or_default(),
                    });
                }
            }
            Ok(Event::Text(e)) => {
                if in_app_meta {
                    model
                        .application
                        .push_str(&e.xml_content(XmlVersion::Explicit1_0));
                }
            }
            Ok(Event::GeneralRef(e)) => {
                if in_app_meta {
                    if let Ok(Some(ch)) = e.resolve_char_ref() {
                        model.application.push(ch);
                    } else if let Some(ent) = quick_xml::escape::resolve_xml_entity(e.as_ref()) {
                        model.application.push_str(ent);
                    }
                }
            }
            Ok(Event::End(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("metadata") {
                    in_app_meta = false;
                } else if tag.eq_ignore_ascii_case("mesh") {
                    in_mesh = false;
                } else if tag.eq_ignore_ascii_case("object") {
                    if let Some(obj) = cur_obj.take() {
                        model.objects.push(obj);
                    }
                    in_mesh = false;
                } else if tag.eq_ignore_ascii_case("build") {
                    in_build = false;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return Err(FormatError::from("invalid 3MF model XML".to_owned())),
            _ => {}
        }
    }
    let trimmed_app = model.application.trim().to_owned();
    model.application = trimmed_app;
    Ok(model)
}

fn push_vertex(e: &BytesStart<'_>, cur_obj: &mut Option<Xml3mfObject>) -> FormatResult<()> {
    let Some(obj) = cur_obj.as_mut() else {
        return Ok(());
    };
    let Some(mesh) = obj.mesh.as_mut() else {
        return Ok(());
    };
    let x = attr_local_value(e, "x")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .ok_or_else(|| FormatError::from("invalid 3MF vertex coordinate".to_owned()))?;
    let y = attr_local_value(e, "y")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .ok_or_else(|| FormatError::from("invalid 3MF vertex coordinate".to_owned()))?;
    let z = attr_local_value(e, "z")
        .and_then(|v| v.trim().parse::<f64>().ok())
        .ok_or_else(|| FormatError::from("invalid 3MF vertex coordinate".to_owned()))?;
    mesh.vertices.push([x, y, z]);
    Ok(())
}

fn push_triangle(e: &BytesStart<'_>, cur_obj: &mut Option<Xml3mfObject>) {
    let Some(obj) = cur_obj.as_mut() else {
        return;
    };
    let Some(mesh) = obj.mesh.as_mut() else {
        return;
    };
    if let (Some(v1), Some(v2), Some(v3)) = (
        attr_local_value(e, "v1").and_then(|v| v.trim().parse::<usize>().ok()),
        attr_local_value(e, "v2").and_then(|v| v.trim().parse::<usize>().ok()),
        attr_local_value(e, "v3").and_then(|v| v.trim().parse::<usize>().ok()),
    ) {
        mesh.triangles.push([v1, v2, v3]);
    }
}

fn read_zip_limited(
    archive: &mut ZipArchive<File>,
    idx: usize,
    budget: &mut u64,
) -> FormatResult<Vec<u8>> {
    let entry = archive
        .by_index(idx)
        .map_err(|_| FormatError::from("invalid 3MF archive".to_owned()))?;
    let limit = (*budget).min(MAX_SINGLE_3MF_ENTRY_BYTES);
    let mut data = Vec::new();
    entry
        .take(limit + 1)
        .read_to_end(&mut data)
        .map_err(|_| FormatError::from("invalid 3MF archive".to_owned()))?;
    if (data.len() as u64) > limit {
        return Err(FormatError::from(
            "3MF archive exceeds decompressed size budget".to_owned(),
        ));
    }
    *budget = budget.saturating_sub(data.len() as u64);
    Ok(data)
}

fn norm_zip_path(raw: &str) -> String {
    raw.replace('\\', "/").trim_start_matches('/').to_owned()
}

struct ThreeMfLoader {
    archive: ZipArchive<File>,
    entries: HashMap<String, usize>,
    budget: u64,
    cache: HashMap<String, Xml3mfModel>,
}

impl ThreeMfLoader {
    fn ensure_model(&mut self, rel: &str) -> FormatResult<String> {
        let norm = norm_zip_path(rel);
        if self.cache.contains_key(&norm) {
            return Ok(norm);
        }
        let Some(&idx) = self.entries.get(&norm) else {
            return Err(FormatError::from(format!("missing 3MF model file: {norm}")));
        };
        let data = read_zip_limited(&mut self.archive, idx, &mut self.budget)?;
        let model = parse_3mf_model_xml(&data)?;
        self.cache.insert(norm.clone(), model);
        Ok(norm)
    }
}

struct WalkCounters {
    root_scale: f64,
    total_verts: usize,
    expanded_instances: usize,
    expanded_triangles: usize,
}

struct Walk3mfCtx<'a> {
    loader: &'a mut ThreeMfLoader,
    active_stack: &'a mut HashSet<String>,
    total_acc: &'a mut MeshAccum,
    part_acc: &'a mut MeshAccum,
    counters: &'a mut WalkCounters,
}

fn walk_3mf_object(
    ctx: &mut Walk3mfCtx<'_>,
    model_path: &str,
    obj_id: &str,
    xform: Mat3x4,
    depth: usize,
) -> FormatResult<()> {
    if depth > MAX_3MF_DEPTH {
        return Err(FormatError::from(format!(
            "3MF component nesting exceeds maximum depth ({MAX_3MF_DEPTH})"
        )));
    }
    ctx.counters.expanded_instances += 1;
    if ctx.counters.expanded_instances > MAX_3MF_INSTANCES {
        return Err(FormatError::from(format!(
            "3MF archive exceeds expanded instance budget ({MAX_3MF_INSTANCES})"
        )));
    }
    let norm_path = norm_zip_path(model_path);
    let stack_key = format!("{norm_path}#{obj_id}");
    if ctx.active_stack.contains(&stack_key) {
        return Err(FormatError::from(format!(
            "3MF component cycle detected at {stack_key}"
        )));
    }
    ctx.active_stack.insert(stack_key.clone());

    let loaded_key = match ctx.loader.ensure_model(&norm_path) {
        Ok(k) => k,
        Err(e) => {
            ctx.active_stack.remove(&stack_key);
            return Err(e);
        }
    };

    let comps_to_walk: Vec<(String, String, Mat3x4)> = {
        let Some(model) = ctx.loader.cache.get(&loaded_key) else {
            ctx.active_stack.remove(&stack_key);
            return Ok(());
        };
        let scale = if model.unit.trim().is_empty() {
            ctx.counters.root_scale
        } else {
            unit_scale_to_mm(&model.unit)
        };
        let Some(target) = model.objects.iter().find(|o| o.id == obj_id) else {
            ctx.active_stack.remove(&stack_key);
            return Ok(());
        };
        if let Some(mesh) = &target.mesh {
            ctx.counters.total_verts += mesh.vertices.len();
            for &[i0, i1, i2] in &mesh.triangles {
                if i0 >= mesh.vertices.len()
                    || i1 >= mesh.vertices.len()
                    || i2 >= mesh.vertices.len()
                {
                    continue;
                }
                ctx.counters.expanded_triangles += 1;
                if ctx.counters.expanded_triangles > MAX_3MF_TRIANGLES {
                    ctx.active_stack.remove(&stack_key);
                    return Err(FormatError::from(format!(
                        "3MF archive exceeds expanded triangle budget ({MAX_3MF_TRIANGLES})"
                    )));
                }
                let v0 = apply_3x4(
                    xform,
                    [
                        mesh.vertices[i0][0] * scale,
                        mesh.vertices[i0][1] * scale,
                        mesh.vertices[i0][2] * scale,
                    ],
                );
                let v1 = apply_3x4(
                    xform,
                    [
                        mesh.vertices[i1][0] * scale,
                        mesh.vertices[i1][1] * scale,
                        mesh.vertices[i1][2] * scale,
                    ],
                );
                let v2 = apply_3x4(
                    xform,
                    [
                        mesh.vertices[i2][0] * scale,
                        mesh.vertices[i2][1] * scale,
                        mesh.vertices[i2][2] * scale,
                    ],
                );
                if let Err(e) = ctx.total_acc.add_tri(v0, v1, v2) {
                    ctx.active_stack.remove(&stack_key);
                    return Err(e);
                }
                if let Err(e) = ctx.part_acc.add_tri(v0, v1, v2) {
                    ctx.active_stack.remove(&stack_key);
                    return Err(e);
                }
            }
        }
        let mut nexts = Vec::with_capacity(target.components.len());
        for comp in &target.components {
            let next_path = if comp.path.is_empty() {
                norm_path.clone()
            } else {
                comp.path.clone()
            };
            let comp_mat = match parse_transform_3mf(&comp.transform, scale) {
                Ok(m) => m,
                Err(e) => {
                    ctx.active_stack.remove(&stack_key);
                    return Err(e);
                }
            };
            nexts.push((next_path, comp.object_id.clone(), mul_3x4(xform, comp_mat)));
        }
        nexts
    };

    for (next_path, next_obj, next_xform) in comps_to_walk {
        if let Err(e) = walk_3mf_object(ctx, &next_path, &next_obj, next_xform, depth + 1) {
            ctx.active_stack.remove(&stack_key);
            return Err(e);
        }
    }
    ctx.active_stack.remove(&stack_key);
    Ok(())
}

pub fn inspect_3mf(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let file = File::open(path).map_err(|_| FormatError::from("invalid 3MF archive".to_owned()))?;
    let archive =
        ZipArchive::new(file).map_err(|_| FormatError::from("invalid 3MF archive".to_owned()))?;
    if archive.len() > MAX_3MF_ENTRIES {
        return Err(FormatError::from(format!(
            "3MF archive exceeds maximum entry count ({MAX_3MF_ENTRIES})"
        )));
    }
    let mut entries = HashMap::with_capacity(archive.len());
    let mut ordered_names = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        if let Some(name) = archive.name_for_index(i) {
            let norm = norm_zip_path(name);
            ordered_names.push(norm.clone());
            entries.insert(norm, i);
        }
    }
    let mut loader = ThreeMfLoader {
        archive,
        entries,
        budget: MAX_DECOMPRESSED_3MF_BYTES,
        cache: HashMap::new(),
    };

    let mut root_path = "3D/3dmodel.model".to_owned();
    if !loader.entries.contains_key(&root_path) {
        for k in &ordered_names {
            if k.to_ascii_lowercase().ends_with(".model") {
                root_path.clone_from(k);
                break;
            }
        }
    }
    loader.ensure_model(&root_path)?;

    let mut meta = ThreeMFMetadata::default();
    let (root_scale, build_items, root_obj_infos) = {
        let Some(root_model) = loader.cache.get(&root_path) else {
            return Err(FormatError::from("missing 3MF model file".to_owned()));
        };
        if !root_model.application.is_empty() {
            meta.application.clone_from(&root_model.application);
        }
        let items: Vec<(String, String)> = root_model
            .build_items
            .iter()
            .map(|it| (it.object_id.clone(), it.transform.clone()))
            .collect();
        let objs: Vec<(String, String, bool)> = root_model
            .objects
            .iter()
            .map(|o| (o.id.clone(), o.name.clone(), o.mesh.is_some()))
            .collect();
        (unit_scale_to_mm(&root_model.unit), items, objs)
    };

    let mut obj_names: HashMap<String, String> = HashMap::new();
    let mut obj_extruders: HashMap<String, i32> = HashMap::new();
    let mut plate_queues: HashMap<String, Vec<i32>> = HashMap::new();

    if let Some(&idx) = loader.entries.get("Metadata/model_settings.config") {
        let data = read_zip_limited(&mut loader.archive, idx, &mut loader.budget)?;
        parse_model_settings(
            &data,
            &mut obj_names,
            &mut obj_extruders,
            &mut plate_queues,
            &mut meta,
        );
    }
    if let Some(&idx) = loader.entries.get("Metadata/slice_info.config") {
        let data = read_zip_limited(&mut loader.archive, idx, &mut loader.budget)?;
        parse_slice_info(&data, &mut meta);
    }
    if let Some(&idx) = loader.entries.get("Metadata/project_settings.config") {
        let data = read_zip_limited(&mut loader.archive, idx, &mut loader.budget)?;
        parse_project_settings(&data, &mut meta);
    }
    for name in &ordered_names {
        let low = name.to_ascii_lowercase();
        let ext_is = |want: &str| {
            Path::new(name)
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case(want))
        };
        if low.starts_with("metadata/plate_") && ext_is("gcode") {
            meta.has_gcode = true;
            meta.gcode_entries.push(name.clone());
            if let Some(num_str) = low
                .strip_prefix("metadata/plate_")
                .and_then(|s| s.strip_suffix(".gcode"))
                && let Ok(pid) = num_str.parse::<i32>()
                && pid > 0
            {
                for pl in &mut meta.plates {
                    if pl.id == pid {
                        pl.has_gcode = true;
                        pl.gcode_entry.clone_from(name);
                    }
                }
            }
        }
        if low.starts_with("metadata/plate_")
            && ext_is("json")
            && let Some(&idx) = loader.entries.get(name)
            && let Ok(data) = read_zip_limited(&mut loader.archive, idx, &mut loader.budget)
        {
            parse_plate_json_fallback(&data, &mut meta);
        }
    }
    meta.gcode_entries.sort();
    if meta.bed_size_mm.is_none() {
        meta.bed_size_mm = match meta.printer_model_id.as_str() {
            "N1" => Some([180.0, 180.0, 180.0]),
            "N2S" | "C11" | "C12" | "C13" | "BL-P001" | "BL-P002" => Some([256.0, 256.0, 256.0]),
            "O1D" => Some([350.0, 320.0, 325.0]),
            _ => None,
        };
    }
    for pl in &mut meta.plates {
        if pl.bed_type.is_empty() && !meta.bed_type.is_empty() {
            pl.bed_type.clone_from(&meta.bed_type);
        }
        if pl.bed_size_mm.is_none() {
            pl.bed_size_mm = meta.bed_size_mm;
        }
        if pl.layer_height_mm == 0.0 && meta.layer_height_mm > 0.0 {
            pl.layer_height_mm = meta.layer_height_mm;
        }
    }

    let mut filament_colors: HashMap<i32, String> = HashMap::new();
    for f in &meta.filaments {
        if !f.color.is_empty() {
            filament_colors.insert(f.id, f.color.clone());
        }
    }

    let mut total_acc = MeshAccum::new(EdgeTracking::Enabled);
    let mut counters = WalkCounters {
        root_scale,
        total_verts: 0,
        expanded_instances: 0,
        expanded_triangles: 0,
    };
    let mut obj_occurrence: HashMap<String, usize> = HashMap::new();

    if build_items.is_empty() {
        for (oid, oname, has_mesh) in &root_obj_infos {
            if !has_mesh {
                continue;
            }
            let mut part_acc = MeshAccum::new(EdgeTracking::Enabled);
            let mut active_stack = HashSet::new();
            let mut ctx = Walk3mfCtx {
                loader: &mut loader,
                active_stack: &mut active_stack,
                total_acc: &mut total_acc,
                part_acc: &mut part_acc,
                counters: &mut counters,
            };
            walk_3mf_object(&mut ctx, &root_path, oid, identity_3x4(), 0)?;
            let name = if oname.is_empty() {
                format!("Object {oid}")
            } else {
                oname.clone()
            };
            let mut part = PartSummary {
                id: format!("obj-{oid}"),
                name,
                triangles: part_acc.triangles,
                ..PartSummary::default()
            };
            if part_acc.has_verts {
                part.dimensions = Some([
                    round2(part_acc.bounds_max()[0] - part_acc.bounds_min()[0]),
                    round2(part_acc.bounds_max()[1] - part_acc.bounds_min()[1]),
                    round2(part_acc.bounds_max()[2] - part_acc.bounds_min()[2]),
                ]);
                let pm = part_acc.compute_manifold();
                part.volume_cm3 = part_acc.valid_solid_volume_cm3(&pm);
            }
            s.parts.push(part);
        }
    } else {
        for (idx, (obj_id, xform_str)) in build_items.iter().enumerate() {
            let mut part_acc = MeshAccum::new(EdgeTracking::Enabled);
            let xform = parse_transform_3mf(xform_str, root_scale)?;
            let mut active_stack = HashSet::new();
            let mut ctx = Walk3mfCtx {
                loader: &mut loader,
                active_stack: &mut active_stack,
                total_acc: &mut total_acc,
                part_acc: &mut part_acc,
                counters: &mut counters,
            };
            walk_3mf_object(&mut ctx, &root_path, obj_id, xform, 0)?;
            let mut name = obj_names.get(obj_id).cloned().unwrap_or_default();
            if name.is_empty() {
                for (oid, oname, _) in &root_obj_infos {
                    if oid == obj_id && !oname.is_empty() {
                        name.clone_from(oname);
                        break;
                    }
                }
            }
            if name.is_empty() {
                name = format!("Object {obj_id}");
            }
            let occ = *obj_occurrence.get(obj_id).unwrap_or(&0);
            obj_occurrence.insert(obj_id.clone(), occ + 1);
            let plate_id = plate_queues.get(obj_id).map_or(0, |q| {
                if q.is_empty() {
                    0
                } else if occ < q.len() {
                    q[occ]
                } else {
                    q[q.len() - 1]
                }
            });
            let extruder = obj_extruders.get(obj_id).copied().unwrap_or(0);
            let color = filament_colors.get(&extruder).cloned().unwrap_or_default();
            let part_id = format!("item-{idx}-obj-{obj_id}");
            if plate_id > 0
                && let Some(pl) = meta.plates.iter_mut().find(|p| p.id == plate_id)
            {
                pl.part_ids.push(part_id.clone());
            }
            let mut part = PartSummary {
                id: part_id,
                name,
                triangles: part_acc.triangles,
                extruder,
                color,
                plate_id,
                dimensions: None,
                volume_cm3: None,
            };
            if part_acc.has_verts {
                part.dimensions = Some([
                    round2(part_acc.bounds_max()[0] - part_acc.bounds_min()[0]),
                    round2(part_acc.bounds_max()[1] - part_acc.bounds_min()[1]),
                    round2(part_acc.bounds_max()[2] - part_acc.bounds_min()[2]),
                ]);
                let pm = part_acc.compute_manifold();
                part.volume_cm3 = part_acc.valid_solid_volume_cm3(&pm);
            }
            s.parts.push(part);
        }
    }

    s.vertices = counters.total_verts;
    total_acc.finalize_into(s)?;
    s.three_mf = Some(meta);
    Ok(())
}

fn parse_model_settings(
    data: &[u8],
    obj_names: &mut HashMap<String, String>,
    obj_extruders: &mut HashMap<String, i32>,
    plate_queues: &mut HashMap<String, Vec<i32>>,
    meta: &mut ThreeMFMetadata,
) {
    let mut reader = Reader::from_reader(data);
    let mut buf = Vec::new();
    let mut cur_obj_id: Option<String> = None;
    let mut cur_plate: Option<(PlateSummary, HashSet<String>)> = None;
    let mut in_instance = false;
    let mut plate_idx = 0usize;

    let handle_meta = |e: &BytesStart<'_>,
                       cur_obj_id: &Option<String>,
                       cur_plate: &mut Option<(PlateSummary, HashSet<String>)>,
                       in_instance: bool,
                       obj_names: &mut HashMap<String, String>,
                       obj_extruders: &mut HashMap<String, i32>,
                       plate_queues: &mut HashMap<String, Vec<i32>>| {
        let key = attr_local_value(e, "key").unwrap_or_default();
        let val = attr_local_value(e, "value").unwrap_or_default();
        if let Some(oid) = cur_obj_id {
            match key.as_str() {
                "name" if !val.is_empty() => {
                    obj_names.insert(oid.clone(), val);
                }
                "extruder" => {
                    if let Ok(n) = val.parse::<i32>() {
                        obj_extruders.insert(oid.clone(), n);
                    }
                }
                _ => {}
            }
        } else if let Some((ps, seen)) = cur_plate.as_mut() {
            if in_instance {
                if key == "object_id" && !val.is_empty() {
                    plate_queues.entry(val.clone()).or_default().push(ps.id);
                    if seen.insert(val.clone()) {
                        ps.object_ids.push(val);
                    }
                }
            } else {
                match key.as_str() {
                    "plater_id" => {
                        if let Ok(n) = val.parse::<i32>()
                            && n > 0
                        {
                            ps.id = n;
                        }
                    }
                    "plater_name" => {
                        let trimmed = val.trim();
                        if !trimmed.is_empty() {
                            trimmed.clone_into(&mut ps.name);
                        }
                    }
                    _ => {}
                }
            }
        }
    };

    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("object") {
                    cur_obj_id = Some(attr_local_value(e, "id").unwrap_or_default());
                } else if tag.eq_ignore_ascii_case("plate") {
                    plate_idx += 1;
                    cur_plate = Some((
                        PlateSummary {
                            id: plate_idx as i32,
                            name: format!("Plate {plate_idx}"),
                            ..PlateSummary::default()
                        },
                        HashSet::new(),
                    ));
                } else if tag.eq_ignore_ascii_case("model_instance") && cur_plate.is_some() {
                    in_instance = true;
                } else if tag.eq_ignore_ascii_case("metadata") {
                    handle_meta(
                        e,
                        &cur_obj_id,
                        &mut cur_plate,
                        in_instance,
                        obj_names,
                        obj_extruders,
                        plate_queues,
                    );
                }
            }
            Ok(Event::Empty(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case("metadata") {
                    handle_meta(
                        e,
                        &cur_obj_id,
                        &mut cur_plate,
                        in_instance,
                        obj_names,
                        obj_extruders,
                        plate_queues,
                    );
                }
            }
            Ok(Event::End(ref e)) => {
                let name = e.local_name();
                let tag = name.as_ref();
                if tag.eq_ignore_ascii_case("object") {
                    cur_obj_id = None;
                } else if tag.eq_ignore_ascii_case("model_instance") {
                    in_instance = false;
                } else if tag.eq_ignore_ascii_case("plate") {
                    if let Some((ps, _)) = cur_plate.take() {
                        meta.plates.push(ps);
                    }
                    in_instance = false;
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
}

#[derive(Default)]
struct SlicePlateRaw {
    plate_id: Option<i32>,
    printer_model_id: String,
    nozzle_mm: f64,
    pred_sec: i32,
    weight_g: f64,
    support_used: bool,
    filaments: Vec<FilamentInfo>,
    total_m: f64,
    total_cm3: f64,
    max_layer: i32,
}

fn parse_slice_info(data: &[u8], meta: &mut ThreeMFMetadata) {
    let mut reader = Reader::from_reader(data);
    let mut buf = Vec::new();
    let mut plates: Vec<SlicePlateRaw> = Vec::new();
    let mut cur: Option<SlicePlateRaw> = None;

    let handle_el = |e: &BytesStart<'_>, cur: &mut Option<SlicePlateRaw>| {
        let Some(p) = cur.as_mut() else {
            return;
        };
        let name = e.local_name();
        let tag = name.as_ref();
        if tag.eq_ignore_ascii_case("metadata") {
            let key = attr_local_value(e, "key").unwrap_or_default();
            let val = attr_local_value(e, "value").unwrap_or_default();
            match key.as_str() {
                "index" => {
                    if let Ok(n) = val.trim().parse::<i32>()
                        && n > 0
                    {
                        p.plate_id = Some(n);
                    }
                }
                "printer_model_id" => val.trim().clone_into(&mut p.printer_model_id),
                "nozzle_diameters" => {
                    if let Some(first) = val.split(',').next()
                        && let Ok(v) = first.trim().parse::<f64>()
                        && is_finite(v)
                    {
                        p.nozzle_mm = v;
                    }
                }
                "prediction" => {
                    if let Ok(n) = val.trim().parse::<i32>() {
                        p.pred_sec = n;
                    }
                }
                "weight" => {
                    if let Ok(v) = val.trim().parse::<f64>()
                        && is_finite(v)
                    {
                        p.weight_g = round2(v);
                    }
                }
                "support_used" => {
                    p.support_used = val.trim().eq_ignore_ascii_case("true") || val == "1";
                }
                _ => {}
            }
        } else if tag.eq_ignore_ascii_case("filament") {
            let id = attr_local_value(e, "id")
                .and_then(|v| v.parse::<i32>().ok())
                .unwrap_or(0);
            let ftype = attr_local_value(e, "type").unwrap_or_default();
            let color = attr_local_value(e, "color").unwrap_or_default();
            let used_m = attr_local_value(e, "used_m")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|&v| is_finite(v))
                .unwrap_or(0.0);
            let used_g = attr_local_value(e, "used_g")
                .and_then(|v| v.parse::<f64>().ok())
                .filter(|&v| is_finite(v))
                .unwrap_or(0.0);
            let used_cm3 = if used_m > 0.0 {
                round2(used_m * 100.0 * PI * 0.0875 * 0.0875)
            } else {
                0.0
            };
            p.total_m += used_m;
            p.total_cm3 += used_cm3;
            p.filaments.push(FilamentInfo {
                id,
                filament_type: ftype,
                color,
                used_g: round2(used_g),
                used_m: round2(used_m),
                used_cm3,
                ..FilamentInfo::default()
            });
        } else if tag.eq_ignore_ascii_case("layer_filament_list")
            && let Some(ranges) = attr_local_value(e, "layer_ranges")
        {
            for tok in ranges.split_whitespace() {
                if let Ok(n) = tok.parse::<i32>() {
                    let next = n.saturating_add(1);
                    if next > p.max_layer {
                        p.max_layer = next;
                    }
                }
            }
        }
    };

    loop {
        buf.clear();
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case("plate") {
                    cur = Some(SlicePlateRaw::default());
                } else {
                    handle_el(e, &mut cur);
                }
            }
            Ok(Event::Empty(ref e)) => handle_el(e, &mut cur),
            Ok(Event::End(ref e)) => {
                if e.local_name().as_ref().eq_ignore_ascii_case("plate")
                    && let Some(p) = cur.take()
                {
                    plates.push(p);
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => return,
            _ => {}
        }
    }

    for (idx, p) in plates.into_iter().enumerate() {
        let plate_id = p.plate_id.unwrap_or((idx + 1) as i32);
        let pos = if let Some(existing) = meta.plates.iter().position(|pl| pl.id == plate_id) {
            existing
        } else {
            meta.plates.push(PlateSummary {
                id: plate_id,
                name: format!("Plate {plate_id}"),
                ..PlateSummary::default()
            });
            meta.plates.len() - 1
        };
        let target = &mut meta.plates[pos];
        if !p.printer_model_id.is_empty() {
            target.printer_model_id.clone_from(&p.printer_model_id);
            if target.printer_model.is_empty() {
                printer_model_name(&p.printer_model_id).clone_into(&mut target.printer_model);
            }
        }
        if p.nozzle_mm > 0.0 {
            target.nozzle_diameter_mm = p.nozzle_mm;
        }
        if p.pred_sec > 0 {
            target.estimated_time_sec = p.pred_sec;
        }
        if p.weight_g > 0.0 {
            target.estimated_weight_g = p.weight_g;
        }
        if p.max_layer > 0 {
            target.layer_count = p.max_layer;
        }
        target.support_used = p.support_used;
        if p.total_m > 0.0 {
            target.total_filament_m = round2(p.total_m);
        }
        if p.total_cm3 > 0.0 {
            target.total_filament_cm3 = round2(p.total_cm3);
        }
        if !p.filaments.is_empty() {
            target.filaments.clone_from(&p.filaments);
        }
        if idx == 0 {
            if !p.printer_model_id.is_empty() {
                meta.printer_model_id.clone_from(&p.printer_model_id);
                if meta.printer_model.is_empty() {
                    meta.printer_model = printer_model_name(&p.printer_model_id).to_owned();
                }
            }
            if p.nozzle_mm > 0.0 {
                meta.nozzle_diameter_mm = p.nozzle_mm;
            }
            if p.pred_sec > 0 {
                meta.estimated_time_sec = p.pred_sec;
            }
            if p.weight_g > 0.0 {
                meta.estimated_weight_g = p.weight_g;
            }
            if p.total_m > 0.0 {
                meta.total_filament_m = round2(p.total_m);
            }
            if p.total_cm3 > 0.0 {
                meta.total_filament_cm3 = round2(p.total_cm3);
            }
            if p.max_layer > 0 {
                meta.layer_count = p.max_layer;
            }
            if p.support_used {
                meta.support_enabled = true;
            }
            if !p.filaments.is_empty() {
                meta.filaments = p.filaments;
            }
        }
    }
}

fn json_str_field(raw: &serde_json::Map<String, Value>, key: &str) -> String {
    raw.get(key)
        .and_then(Value::as_str)
        .map_or_else(String::new, |s| s.trim().to_owned())
}

fn json_float_field(raw: &serde_json::Map<String, Value>, key: &str) -> f64 {
    match raw.get(key) {
        Some(Value::String(s)) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|&v| is_finite(v))
            .unwrap_or(0.0),
        Some(Value::Number(n)) => n.as_f64().filter(|&v| is_finite(v)).unwrap_or(0.0),
        _ => 0.0,
    }
}

fn json_str_list(raw: &serde_json::Map<String, Value>, key: &str) -> Vec<String> {
    let Some(arr) = raw.get(key).and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .map(|item| {
            item.as_str()
                .map_or_else(String::new, |s| s.trim().to_owned())
        })
        .collect()
}

fn json_float_at(list: &[String], idx: usize) -> f64 {
    list.get(idx)
        .and_then(|s| s.trim().parse::<f64>().ok())
        .filter(|&v| is_finite(v))
        .unwrap_or(0.0)
}

fn parse_project_settings(data: &[u8], meta: &mut ThreeMFMetadata) {
    let Ok(Value::Object(raw)) = serde_json::from_slice::<Value>(data) else {
        return;
    };
    let ps_id = json_str_field(&raw, "printer_settings_id");
    if ps_id.is_empty() {
        let pm = json_str_field(&raw, "printer_model");
        if !pm.is_empty() && meta.printer_model.is_empty() {
            meta.printer_model = pm;
        }
    } else {
        meta.printer_model = ps_id;
    }
    let prof = json_str_field(&raw, "print_settings_id");
    if !prof.is_empty() {
        meta.print_profile = prof;
    }
    let bed = json_str_field(&raw, "curr_bed_type");
    if !bed.is_empty() {
        meta.bed_type = normalize_bed_type(&bed);
    }
    if let Some(area) = parse_printable_area(&json_str_list(&raw, "printable_area")) {
        let mut h = json_float_field(&raw, "printable_height");
        if h <= 0.0 || h > MAX_BED_EXTENT_MM {
            h = 250.0;
        }
        meta.bed_size_mm = Some([area[0], area[1], round2(h)]);
    }
    let lh = json_float_field(&raw, "layer_height");
    if lh > 0.0 {
        meta.layer_height_mm = lh;
    }
    let flh = json_float_field(&raw, "initial_layer_print_height");
    if flh > 0.0 {
        meta.first_layer_height_mm = flh;
    }
    let inf_d = json_str_field(&raw, "sparse_infill_density");
    if !inf_d.is_empty() {
        meta.infill_density = inf_d;
    }
    let inf_p = json_str_field(&raw, "sparse_infill_pattern");
    if !inf_p.is_empty() {
        meta.infill_pattern = inf_p;
    }
    let wl = json_float_field(&raw, "wall_loops").round() as i32;
    if wl > 0 {
        meta.wall_loops = wl;
    }
    let tsl = json_float_field(&raw, "top_shell_layers").round() as i32;
    if tsl > 0 {
        meta.top_shell_layers = tsl;
    }
    let bsl = json_float_field(&raw, "bottom_shell_layers").round() as i32;
    if bsl > 0 {
        meta.bottom_shell_layers = bsl;
    }
    let sup = json_str_field(&raw, "enable_support");
    if sup == "1" || sup.eq_ignore_ascii_case("true") {
        meta.support_enabled = true;
    }
    let sup_t = json_str_field(&raw, "support_type");
    if !sup_t.is_empty() {
        meta.support_type = sup_t;
    }
    let brim_t = json_str_field(&raw, "brim_type");
    if !brim_t.is_empty() {
        meta.brim_type = brim_t;
    }
    let brim_w = json_float_field(&raw, "brim_width");
    if brim_w > 0.0 {
        meta.brim_width_mm = brim_w;
    }
    if meta.nozzle_diameter_mm == 0.0 {
        let nd = json_float_at(&json_str_list(&raw, "nozzle_diameter"), 0);
        if nd > 0.0 {
            meta.nozzle_diameter_mm = nd;
        }
    }

    let nozzle_temps = json_str_list(&raw, "nozzle_temperature");
    let nozzle_init_temps = json_str_list(&raw, "nozzle_temperature_initial_layer");
    let bed_key = meta.bed_type.to_ascii_lowercase();
    let (mut bed_temps, bed_init_temps) = if bed_key.contains("textured") {
        (
            json_str_list(&raw, "textured_plate_temp"),
            json_str_list(&raw, "textured_plate_temp_initial_layer"),
        )
    } else if bed_key.contains("supertack") {
        (
            json_str_list(&raw, "supertack_plate_temp"),
            json_str_list(&raw, "supertack_plate_temp_initial_layer"),
        )
    } else if bed_key.contains("cool") {
        (
            json_str_list(&raw, "cool_plate_temp"),
            json_str_list(&raw, "cool_plate_temp_initial_layer"),
        )
    } else if bed_key.contains("engineering") {
        (
            json_str_list(&raw, "eng_plate_temp"),
            json_str_list(&raw, "eng_plate_temp_initial_layer"),
        )
    } else {
        (
            json_str_list(&raw, "hot_plate_temp"),
            json_str_list(&raw, "hot_plate_temp_initial_layer"),
        )
    };
    if bed_temps.is_empty() {
        bed_temps = json_str_list(&raw, "textured_plate_temp");
    }
    let nt0 = json_float_at(&nozzle_temps, 0);
    if nt0 > 0.0 {
        meta.nozzle_temp_c = nt0;
    }
    let nti0 = json_float_at(&nozzle_init_temps, 0);
    if nti0 > 0.0 {
        meta.nozzle_temp_initial_c = nti0;
    }
    let bt0 = json_float_at(&bed_temps, 0);
    if bt0 > 0.0 {
        meta.bed_temp_c = bt0;
    }
    let bti0 = json_float_at(&bed_init_temps, 0);
    if bti0 > 0.0 {
        meta.bed_temp_initial_c = bti0;
    }

    let colors = json_str_list(&raw, "filament_colour");
    let types = json_str_list(&raw, "filament_type");
    let vendors = json_str_list(&raw, "filament_vendor");
    let profiles = json_str_list(&raw, "filament_settings_id");
    let densities = json_str_list(&raw, "filament_density");
    let costs = json_str_list(&raw, "filament_cost");

    if meta.filaments.is_empty() {
        for (i, col) in colors.iter().enumerate() {
            if col.is_empty() {
                continue;
            }
            let ft = types
                .get(i)
                .filter(|s| !s.is_empty())
                .map_or("PLA", String::as_str);
            meta.filaments.push(FilamentInfo {
                id: (i + 1) as i32,
                filament_type: ft.to_owned(),
                color: col.clone(),
                ..FilamentInfo::default()
            });
        }
    }
    let enrich = |fils: &mut [FilamentInfo]| -> f64 {
        let mut total_cost = 0.0;
        for (i, fi) in fils.iter_mut().enumerate() {
            let idx = if fi.id >= 1 && ((fi.id - 1) as usize) < types.len() {
                (fi.id - 1) as usize
            } else {
                i
            };
            if let Some(v) = vendors.get(idx)
                && !v.is_empty()
                && fi.vendor.is_empty()
            {
                fi.vendor.clone_from(v);
            }
            if let Some(p) = profiles.get(idx)
                && !p.is_empty()
                && fi.profile.is_empty()
            {
                fi.profile.clone_from(p);
            }
            let d = json_float_at(&densities, idx);
            if d > 0.0 && fi.density_gcm3 == 0.0 {
                fi.density_gcm3 = d;
            }
            let c = json_float_at(&costs, idx);
            if c > 0.0 && fi.cost_per_kg == 0.0 {
                fi.cost_per_kg = c;
            }
            let nt = json_float_at(&nozzle_temps, idx);
            if nt > 0.0 && fi.nozzle_temp_c == 0.0 {
                fi.nozzle_temp_c = nt;
            }
            let bt = json_float_at(&bed_temps, idx);
            if bt > 0.0 && fi.bed_temp_c == 0.0 {
                fi.bed_temp_c = bt;
            }
            if fi.used_g > 0.0 && fi.cost_per_kg > 0.0 {
                fi.estimated_cost = round2((fi.used_g / 1000.0) * fi.cost_per_kg);
                total_cost += fi.estimated_cost;
            }
        }
        round2(total_cost)
    };
    let cost = enrich(&mut meta.filaments);
    if cost > 0.0 {
        meta.estimated_cost = cost;
    }
    for pl in &mut meta.plates {
        let _ = enrich(&mut pl.filaments);
    }
}

#[derive(Deserialize, Default)]
struct PlateJsonFallback {
    #[serde(default)]
    nozzle_diameter: f64,
    #[serde(default)]
    bed_type: String,
    #[serde(default)]
    filament_colors: Vec<String>,
}

fn parse_plate_json_fallback(data: &[u8], meta: &mut ThreeMFMetadata) {
    let Ok(pj) = serde_json::from_slice::<PlateJsonFallback>(data) else {
        return;
    };
    if meta.bed_type.is_empty() && !pj.bed_type.is_empty() {
        meta.bed_type = normalize_bed_type(&pj.bed_type);
    }
    if meta.nozzle_diameter_mm == 0.0 && pj.nozzle_diameter > 0.0 && is_finite(pj.nozzle_diameter) {
        meta.nozzle_diameter_mm = round2(pj.nozzle_diameter);
    }
    if meta.filaments.is_empty() {
        for (i, col) in pj.filament_colors.into_iter().enumerate() {
            if !col.is_empty() {
                meta.filaments.push(FilamentInfo {
                    id: (i + 1) as i32,
                    filament_type: "Filament".to_owned(),
                    color: col,
                    ..FilamentInfo::default()
                });
            }
        }
    }
}
