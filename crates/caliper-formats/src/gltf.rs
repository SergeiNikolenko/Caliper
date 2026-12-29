//! glTF 2.0, GLB, and VRM inspector.

use crate::error::{FormatError, FormatResult};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

use serde::Deserialize;

use crate::companions::CompanionCollector;
use crate::mesh::{EdgeTracking, MeshAccum, Vec3};
use crate::sanitize::{ensure_finite_all, is_finite, round2, round3, safe_inspect_io_error};
use crate::types::{PartSummary, Summary};

const MAX_GLTF_NODE_VISITS: usize = 10_000;
const MAX_GLB_JSON_CHUNK: u32 = 32 << 20;

type Mat4 = [f64; 16];

fn identity_mat4() -> Mat4 {
    [
        1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
    ]
}

fn mul_mat4(a: Mat4, b: Mat4) -> Mat4 {
    let mut r = [0.0f64; 16];
    for col in 0..4 {
        for row in 0..4 {
            r[col * 4 + row] = a[row] * b[col * 4]
                + a[4 + row] * b[col * 4 + 1]
                + a[8 + row] * b[col * 4 + 2]
                + a[12 + row] * b[col * 4 + 3];
        }
    }
    r
}

fn apply_mat4(m: Mat4, v: Vec3) -> Vec3 {
    [
        m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
        m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
        m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
    ]
}

fn trs_mat4(t: &[f64], r: &[f64], sc: &[f64]) -> FormatResult<Mat4> {
    let (tx, ty, tz) = if t.len() == 3 {
        (t[0], t[1], t[2])
    } else {
        (0.0, 0.0, 0.0)
    };
    let (qx, qy, qz, qw) = if r.len() == 4 {
        (r[0], r[1], r[2], r[3])
    } else {
        (0.0, 0.0, 0.0, 1.0)
    };
    let (sx, sy, sz) = if sc.len() == 3 {
        (sc[0], sc[1], sc[2])
    } else {
        (1.0, 1.0, 1.0)
    };
    for v in [tx, ty, tz, qx, qy, qz, qw, sx, sy, sz] {
        if !is_finite(v) {
            return Err(FormatError::from(
                "glTF node contains non-finite transform".to_owned(),
            ));
        }
    }
    let (x2, y2, z2) = (qx + qx, qy + qy, qz + qz);
    let (xx, xy, xz) = (qx * x2, qx * y2, qx * z2);
    let (yy, yz, zz) = (qy * y2, qy * z2, qz * z2);
    let (wx, wy, wz) = (qw * x2, qw * y2, qw * z2);
    Ok([
        (1.0 - (yy + zz)) * sx,
        (xy + wz) * sx,
        (xz - wy) * sx,
        0.0,
        (xy - wz) * sy,
        (1.0 - (xx + zz)) * sy,
        (yz + wx) * sy,
        0.0,
        (xz + wy) * sz,
        (yz - wx) * sz,
        (1.0 - (xx + yy)) * sz,
        0.0,
        tx,
        ty,
        tz,
        1.0,
    ])
}

#[derive(Deserialize, Default)]
struct GltfNode {
    #[serde(default)]
    name: String,
    mesh: Option<i64>,
    skin: Option<i64>,
    #[serde(default)]
    children: Vec<i64>,
    #[serde(default)]
    matrix: Vec<f64>,
    #[serde(default)]
    translation: Vec<f64>,
    #[serde(default)]
    rotation: Vec<f64>,
    #[serde(default)]
    scale: Vec<f64>,
}

#[derive(Deserialize, Default)]
struct GltfScene {
    #[serde(default)]
    nodes: Vec<i64>,
}

#[derive(Deserialize, Default)]
struct GltfPrimitive {
    #[serde(default)]
    attributes: HashMap<String, i64>,
    indices: Option<i64>,
    mode: Option<i64>,
    #[serde(default)]
    targets: Vec<serde_json::Value>,
}

#[derive(Deserialize, Default)]
struct GltfMesh {
    #[serde(default)]
    name: String,
    #[serde(default)]
    primitives: Vec<GltfPrimitive>,
}

#[derive(Deserialize, Default)]
struct GltfAccessor {
    #[serde(default)]
    count: usize,
    #[serde(default)]
    min: Vec<f64>,
    #[serde(default)]
    max: Vec<f64>,
}

#[derive(Deserialize, Default)]
struct GltfUriRef {
    #[serde(default)]
    uri: String,
}

#[derive(Deserialize, Default)]
struct GltfDoc {
    scene: Option<i64>,
    #[serde(default)]
    scenes: Vec<GltfScene>,
    #[serde(default)]
    nodes: Vec<GltfNode>,
    #[serde(default)]
    meshes: Vec<GltfMesh>,
    #[serde(default)]
    accessors: Vec<GltfAccessor>,
    #[serde(default)]
    buffers: Vec<GltfUriRef>,
    #[serde(default)]
    images: Vec<GltfUriRef>,
    #[serde(default)]
    animations: Vec<serde_json::Value>,
    #[serde(rename = "extensionsUsed", default)]
    extensions_used: Vec<String>,
    #[serde(rename = "extensionsRequired", default)]
    extensions_required: Vec<String>,
}

pub fn inspect_glb(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let mut file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let mut hdr = [0u8; 12];
    file.read_exact(&mut hdr)
        .map_err(|_| FormatError::from("invalid GLB header".to_owned()))?;
    if u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]) != 0x4654_6C67 {
        return Err(FormatError::from("invalid GLB magic".to_owned()));
    }
    let mut chunk_hdr = [0u8; 8];
    file.read_exact(&mut chunk_hdr)
        .map_err(|_| FormatError::from("invalid GLB chunk header".to_owned()))?;
    let chunk_len = u32::from_le_bytes([chunk_hdr[0], chunk_hdr[1], chunk_hdr[2], chunk_hdr[3]]);
    let chunk_type = u32::from_le_bytes([chunk_hdr[4], chunk_hdr[5], chunk_hdr[6], chunk_hdr[7]]);
    if chunk_type != 0x4E4F_534A || chunk_len > MAX_GLB_JSON_CHUNK {
        return Err(FormatError::from("invalid GLB JSON chunk".to_owned()));
    }
    let mut json_bytes = vec![0u8; chunk_len as usize];
    file.read_exact(&mut json_bytes)
        .map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    populate_gltf_metadata(&json_bytes, None, s)
}

pub fn inspect_gltf(path: &Path, s: &mut Summary) -> FormatResult<()> {
    let data = fs::read(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    populate_gltf_metadata(&data, path.parent(), s)
}

fn gltf_primitive_triangles(mode: Option<i64>, elem_count: usize) -> usize {
    match mode.unwrap_or(4) {
        4 => elem_count / 3,
        5 | 6 => elem_count.saturating_sub(2),
        _ => 0,
    }
}

struct GltfWalkState {
    acc: MeshAccum,
    total_verts: usize,
    total_tris: usize,
    part_idx: usize,
    bounds_reliable: bool,
    visit_count: usize,
}

#[derive(Clone, Copy)]
enum MeshSkinning {
    Rigid,
    Skinned,
}

fn add_mesh_instance(
    doc: &GltfDoc,
    mesh_idx: usize,
    world: Mat4,
    node_name: &str,
    skinning: MeshSkinning,
    state: &mut GltfWalkState,
    parts: &mut Vec<PartSummary>,
) -> FormatResult<()> {
    let Some(mesh) = doc.meshes.get(mesh_idx) else {
        return Ok(());
    };
    if matches!(skinning, MeshSkinning::Skinned) {
        state.bounds_reliable = false;
    }
    let mut mesh_tris = 0usize;
    for prim in &mesh.primitives {
        if !prim.targets.is_empty() {
            state.bounds_reliable = false;
        }
        let Some(&pos_raw) = prim.attributes.get("POSITION") else {
            state.bounds_reliable = false;
            continue;
        };
        let Ok(pos_idx) = usize::try_from(pos_raw) else {
            state.bounds_reliable = false;
            continue;
        };
        let Some(accessor) = doc.accessors.get(pos_idx) else {
            state.bounds_reliable = false;
            continue;
        };
        state.total_verts += accessor.count;
        if accessor.min.len() == 3 && accessor.max.len() == 3 {
            for &val in accessor.min.iter().chain(accessor.max.iter()) {
                if !is_finite(val) {
                    return Err(FormatError::from(
                        "glTF accessor contains non-finite bounds".to_owned(),
                    ));
                }
            }
            for x in [accessor.min[0], accessor.max[0]] {
                for y in [accessor.min[1], accessor.max[1]] {
                    for z in [accessor.min[2], accessor.max[2]] {
                        let p = apply_mat4(world, [x, y, z]);
                        state
                            .acc
                            .expand([p[0] * 1000.0, p[1] * 1000.0, p[2] * 1000.0])?;
                    }
                }
            }
        } else {
            state.bounds_reliable = false;
        }
        let mut elem_count = accessor.count;
        if let Some(ind_raw) = prim.indices
            && let Ok(ind_idx) = usize::try_from(ind_raw)
            && let Some(ind_acc) = doc.accessors.get(ind_idx)
        {
            elem_count = ind_acc.count;
        }
        let pt = gltf_primitive_triangles(prim.mode, elem_count);
        mesh_tris += pt;
        let name = if !mesh.name.is_empty() {
            mesh.name.clone()
        } else if !node_name.is_empty() {
            node_name.to_owned()
        } else {
            format!("Mesh {}", state.part_idx + 1)
        };
        parts.push(PartSummary {
            id: format!("gltf-{}", state.part_idx),
            name,
            triangles: pt,
            ..PartSummary::default()
        });
        state.part_idx += 1;
    }
    state.total_tris += mesh_tris;
    Ok(())
}

fn walk_node(
    doc: &GltfDoc,
    node_raw: i64,
    parent: Mat4,
    stack: &mut HashSet<usize>,
    state: &mut GltfWalkState,
    parts: &mut Vec<PartSummary>,
) -> FormatResult<()> {
    let Ok(node_idx) = usize::try_from(node_raw) else {
        return Ok(());
    };
    let Some(node) = doc.nodes.get(node_idx) else {
        return Ok(());
    };
    if stack.contains(&node_idx) {
        return Err(FormatError::from(
            "glTF node hierarchy cycle detected".to_owned(),
        ));
    }
    state.visit_count += 1;
    if state.visit_count > MAX_GLTF_NODE_VISITS {
        return Err(FormatError::from(
            "glTF scene exceeds node visit budget".to_owned(),
        ));
    }
    stack.insert(node_idx);
    let local = if node.matrix.len() == 16 {
        let mut m = [0.0f64; 16];
        for (i, &val) in node.matrix.iter().enumerate() {
            if !is_finite(val) {
                stack.remove(&node_idx);
                return Err(FormatError::from(
                    "glTF node contains non-finite matrix".to_owned(),
                ));
            }
            m[i] = val;
        }
        m
    } else {
        match trs_mat4(&node.translation, &node.rotation, &node.scale) {
            Ok(m) => m,
            Err(e) => {
                stack.remove(&node_idx);
                return Err(e);
            }
        }
    };
    let world = mul_mat4(parent, local);
    if let Some(mesh_raw) = node.mesh
        && let Ok(mesh_idx) = usize::try_from(mesh_raw)
        && let Err(e) = add_mesh_instance(
            doc,
            mesh_idx,
            world,
            &node.name,
            if node.skin.is_some() {
                MeshSkinning::Skinned
            } else {
                MeshSkinning::Rigid
            },
            state,
            parts,
        )
    {
        stack.remove(&node_idx);
        return Err(e);
    }
    for &child in &node.children {
        if let Err(e) = walk_node(doc, child, world, stack, state, parts) {
            stack.remove(&node_idx);
            return Err(e);
        }
    }
    stack.remove(&node_idx);
    Ok(())
}

pub fn populate_gltf_metadata(
    json_bytes: &[u8],
    base_dir: Option<&Path>,
    s: &mut Summary,
) -> FormatResult<()> {
    let doc: GltfDoc = serde_json::from_slice(json_bytes)
        .map_err(|e| FormatError::from(format!("invalid glTF JSON: {e}")))?;
    s.animations = doc.animations.len();
    let mut bounds_reliable = true;
    for ext in doc
        .extensions_used
        .iter()
        .chain(doc.extensions_required.iter())
    {
        if ext == "KHR_draco_mesh_compression" || ext == "EXT_meshopt_compression" {
            bounds_reliable = false;
        }
    }
    let mut state = GltfWalkState {
        acc: MeshAccum::new(EdgeTracking::Disabled),
        total_verts: 0,
        total_tris: 0,
        part_idx: 0,
        bounds_reliable,
        visit_count: 0,
    };

    if !doc.scenes.is_empty() {
        let scene_idx = doc
            .scene
            .and_then(|v| usize::try_from(v).ok())
            .filter(|&i| i < doc.scenes.len())
            .unwrap_or(0);
        for &root_idx in &doc.scenes[scene_idx].nodes {
            let mut stack = HashSet::new();
            walk_node(
                &doc,
                root_idx,
                identity_mat4(),
                &mut stack,
                &mut state,
                &mut s.parts,
            )?;
        }
    } else if !doc.nodes.is_empty() {
        for (idx, node) in doc.nodes.iter().enumerate() {
            if node.mesh.is_some() {
                let mut stack = HashSet::new();
                walk_node(
                    &doc,
                    idx as i64,
                    identity_mat4(),
                    &mut stack,
                    &mut state,
                    &mut s.parts,
                )?;
            }
        }
    } else {
        for idx in 0..doc.meshes.len() {
            add_mesh_instance(
                &doc,
                idx,
                identity_mat4(),
                "",
                MeshSkinning::Rigid,
                &mut state,
                &mut s.parts,
            )?;
        }
    }

    s.vertices = state.total_verts;
    s.triangles = state.total_tris;
    if state.acc.has_verts && state.bounds_reliable {
        let bbox = [
            round3(state.acc.bounds_min()[0]),
            round3(state.acc.bounds_min()[1]),
            round3(state.acc.bounds_min()[2]),
            round3(state.acc.bounds_max()[0]),
            round3(state.acc.bounds_max()[1]),
            round3(state.acc.bounds_max()[2]),
        ];
        let dims = [
            round2(state.acc.bounds_max()[0] - state.acc.bounds_min()[0]),
            round2(state.acc.bounds_max()[1] - state.acc.bounds_min()[1]),
            round2(state.acc.bounds_max()[2] - state.acc.bounds_min()[2]),
        ];
        ensure_finite_all(&bbox)?;
        ensure_finite_all(&dims)?;
        s.bbox = Some(bbox);
        s.dimensions_mm = Some(dims);
    } else if !state.bounds_reliable {
        s.provisional = true;
    }

    if let Some(dir) = base_dir {
        let mut companions = CompanionCollector::new(dir);
        for b in &doc.buffers {
            let _ = companions.add(dir, &b.uri);
        }
        for img in &doc.images {
            let _ = companions.add(dir, &img.uri);
        }
        s.companions = companions.list();
        s.verified_companions = companions.verified_list();
    }
    Ok(())
}
