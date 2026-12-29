//! Minimal deterministic GLB v2 encoder for native Blender mesh extraction.

use crate::error::{FormatError, FormatResult};
use serde::Serialize;

use crate::MAX_INSPECT_FILE_BYTES;

#[derive(Clone)]
pub struct BlendMaterial {
    pub name: String,
    pub color: [f32; 3],
    pub metallic: f32,
    pub roughness: f32,
}

pub struct GlbMeshInput {
    pub name: String,
    pub positions: Vec<f32>,
    pub indices: Vec<u32>,
    pub mat_index: Option<usize>,
}

#[derive(Serialize)]
struct BvJson {
    buffer: usize,
    #[serde(rename = "byteOffset")]
    byte_offset: usize,
    #[serde(rename = "byteLength")]
    byte_length: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<usize>,
}

#[derive(Serialize)]
struct AccJson {
    #[serde(rename = "bufferView")]
    buffer_view: usize,
    #[serde(rename = "componentType")]
    component_type: usize,
    count: usize,
    #[serde(rename = "type")]
    acc_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    min: Option<[f64; 3]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max: Option<[f64; 3]>,
}

#[derive(Serialize)]
struct PbrJson {
    #[serde(rename = "baseColorFactor")]
    base_color: [f32; 4],
    #[serde(rename = "metallicFactor")]
    metallic: f32,
    #[serde(rename = "roughnessFactor")]
    roughness: f32,
}

#[derive(Serialize)]
struct MatJson<'a> {
    name: &'a str,
    #[serde(rename = "pbrMetallicRoughness")]
    pbr_metallic_roughness: PbrJson,
}

#[derive(Serialize)]
struct PrimAttrJson {
    #[serde(rename = "POSITION")]
    position: usize,
}

#[derive(Serialize)]
struct PrimJson {
    attributes: PrimAttrJson,
    indices: usize,
    mode: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    material: Option<usize>,
}

#[derive(Serialize)]
struct MeshJson {
    name: String,
    primitives: Vec<PrimJson>,
}

#[derive(Serialize)]
struct NodeJson {
    name: String,
    mesh: usize,
}

#[derive(Serialize)]
struct SceneJson {
    nodes: Vec<usize>,
}

#[derive(Serialize)]
struct BufferJson {
    #[serde(rename = "byteLength")]
    byte_length: usize,
}

#[derive(Serialize)]
struct AssetJson {
    version: &'static str,
    generator: &'static str,
}

#[derive(Serialize)]
struct GlbDoc<'a> {
    asset: AssetJson,
    scene: usize,
    scenes: Vec<SceneJson>,
    nodes: Vec<NodeJson>,
    meshes: Vec<MeshJson>,
    #[serde(rename = "bufferViews")]
    buffer_views: Vec<BvJson>,
    accessors: Vec<AccJson>,
    buffers: Vec<BufferJson>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    materials: Vec<MatJson<'a>>,
}

pub fn encode_meshes_to_glb(
    meshes: &[GlbMeshInput],
    mats: &[BlendMaterial],
) -> FormatResult<Vec<u8>> {
    let est_bin: usize = meshes
        .iter()
        .map(|m| m.positions.len() * 4 + m.indices.len() * 4 + 16)
        .sum();
    let mut bin_buf = Vec::with_capacity(est_bin);
    let mut buffer_views = Vec::with_capacity(meshes.len() * 2);
    let mut accessors = Vec::with_capacity(meshes.len() * 2);
    let mut gltf_meshes = Vec::with_capacity(meshes.len());
    let mut gltf_nodes = Vec::with_capacity(meshes.len());
    let mut root_nodes = Vec::with_capacity(meshes.len());
    let gltf_mats: Vec<MatJson<'_>> = mats
        .iter()
        .map(|m| MatJson {
            name: &m.name,
            pbr_metallic_roughness: PbrJson {
                base_color: [m.color[0], m.color[1], m.color[2], 1.0],
                metallic: m.metallic,
                roughness: m.roughness,
            },
        })
        .collect();

    let pad4 = |buf: &mut Vec<u8>| {
        while !buf.len().is_multiple_of(4) {
            buf.push(0);
        }
    };

    for (i, m) in meshes.iter().enumerate() {
        if m.positions.is_empty() || m.indices.is_empty() {
            continue;
        }
        pad4(&mut bin_buf);
        let pos_off = bin_buf.len();
        let mut min_v = [f64::INFINITY; 3];
        let mut max_v = [f64::NEG_INFINITY; 3];
        for chunk in m.positions.as_chunks::<3>().0 {
            for a in 0..3 {
                let v = chunk[a];
                bin_buf.extend_from_slice(&v.to_le_bytes());
                let vf = f64::from(v);
                min_v[a] = min_v[a].min(vf);
                max_v[a] = max_v[a].max(vf);
            }
        }
        let pos_bv = buffer_views.len();
        buffer_views.push(BvJson {
            buffer: 0,
            byte_offset: pos_off,
            byte_length: m.positions.len() * 4,
            target: Some(34_962),
        });
        let pos_acc = accessors.len();
        accessors.push(AccJson {
            buffer_view: pos_bv,
            component_type: 5126,
            count: m.positions.len() / 3,
            acc_type: "VEC3",
            min: Some(min_v),
            max: Some(max_v),
        });

        pad4(&mut bin_buf);
        let idx_off = bin_buf.len();
        for &idx in &m.indices {
            bin_buf.extend_from_slice(&idx.to_le_bytes());
        }
        let idx_bv = buffer_views.len();
        buffer_views.push(BvJson {
            buffer: 0,
            byte_offset: idx_off,
            byte_length: m.indices.len() * 4,
            target: Some(34_963),
        });
        let idx_acc = accessors.len();
        accessors.push(AccJson {
            buffer_view: idx_bv,
            component_type: 5125,
            count: m.indices.len(),
            acc_type: "SCALAR",
            min: None,
            max: None,
        });

        let prim = PrimJson {
            attributes: PrimAttrJson { position: pos_acc },
            indices: idx_acc,
            mode: 4,
            material: m.mat_index.filter(|&mi| mi < gltf_mats.len()),
        };
        let mesh_idx = gltf_meshes.len();
        let name = if m.name.is_empty() {
            format!("Object {}", i + 1)
        } else {
            m.name.clone()
        };
        gltf_meshes.push(MeshJson {
            name: name.clone(),
            primitives: vec![prim],
        });
        let node_idx = gltf_nodes.len();
        gltf_nodes.push(NodeJson {
            name,
            mesh: mesh_idx,
        });
        root_nodes.push(node_idx);
    }
    pad4(&mut bin_buf);

    let doc = GlbDoc {
        asset: AssetJson {
            version: "2.0",
            generator: "Caliper Native Blender Reader",
        },
        scene: 0,
        scenes: vec![SceneJson { nodes: root_nodes }],
        nodes: gltf_nodes,
        meshes: gltf_meshes,
        buffer_views,
        accessors,
        buffers: vec![BufferJson {
            byte_length: bin_buf.len(),
        }],
        materials: gltf_mats,
    };
    let mut json_bytes = serde_json::to_vec(&doc).map_err(|e| e.to_string())?;
    while !json_bytes.len().is_multiple_of(4) {
        json_bytes.push(b' ');
    }
    let total_len = 12usize
        .saturating_add(8)
        .saturating_add(json_bytes.len())
        .saturating_add(8)
        .saturating_add(bin_buf.len());
    if (total_len as u64) > MAX_INSPECT_FILE_BYTES {
        return Err(FormatError::from(format!(
            "file exceeds {} MiB limit",
            MAX_INSPECT_FILE_BYTES >> 20
        )));
    }
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&0x4654_6C67u32.to_le_bytes());
    out.extend_from_slice(&2u32.to_le_bytes());
    out.extend_from_slice(&(total_len as u32).to_le_bytes());
    out.extend_from_slice(&(json_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x4E4F_534Au32.to_le_bytes());
    out.extend_from_slice(&json_bytes);
    out.extend_from_slice(&(bin_buf.len() as u32).to_le_bytes());
    out.extend_from_slice(&0x004E_4942u32.to_le_bytes());
    out.extend_from_slice(&bin_buf);
    Ok(out)
}
