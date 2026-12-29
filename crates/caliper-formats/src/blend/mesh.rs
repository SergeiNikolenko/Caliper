//! Native Blender 2.x-5.x mesh, object transform, and material extractor.

use crate::error::{FormatError, FormatResult};
use std::fs::File;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use rustc_hash::{FxHashMap, FxHashSet};

use crate::MAX_INSPECT_FILE_BYTES;
use crate::blend::glb_writer::{BlendMaterial, GlbMeshInput, encode_meshes_to_glb};
use crate::blend::sdna::{
    BlendBlock, BlendBudget, BlendDna, DnaStruct, MAX_BLEND_BLOCKS, MAX_DECOMPRESSED_BLEND_BYTES,
    decompress_blend_bytes, parse_blend_dna, read_all_bounded_ctx, read_raw_cstring_bounded,
    valid_slice_range, validate_blend_header,
};
use crate::blender_cli::acquire_native_blend_slot;
use crate::mesh::{Vec3, is_finite_vec3};
use crate::sanitize::{is_finite, safe_inspect_io_error};

const MAX_BLEND_MESHES: usize = 8_192;
const MAX_BLEND_VERTICES: usize = 2_000_000;
const MAX_BLEND_TRIANGLES: usize = 2_000_000;
const MAX_BLEND_CORNER_VISITS: usize = 6_000_000;
const MAX_BLEND_TOTAL_LAYERS: usize = 65_536;
const MAX_BLEND_OBJECTS: usize = 4096;
const MAX_BLEND_GLB_BIN_BYTES: usize = 56 << 20;
const MAX_DNA_CUSTOM_LAYERS: usize = 4096;
const MAX_BLEND_ATTR_NAME_BYTES: usize = 256;
const MAX_SHARED_DATA_BLOCK_USES: usize = 8;
const NATIVE_BLEND_TIMEOUT: Duration = Duration::from_secs(10);

struct BlendMeshData {
    name: String,
    verts: Vec<[f32; 3]>,
    indices: Vec<u32>,
    mat_ptr: u64,
}

fn clamp_f32(v: f32, lo: f32, hi: f32) -> f32 {
    if v.is_nan() || v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

fn apply_mat4(m: [f64; 16], v: Vec3) -> Vec3 {
    [
        m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12],
        m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13],
        m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14],
    ]
}

fn read_blender_object_matrix(dna: &BlendDna, buf: &[u8], ob_st: &DnaStruct) -> [f64; 16] {
    for field in ["object_to_world", "obmat"] {
        if let Some(f) = ob_st.fields.get(field)
            && f.count >= 16
            && f.elem_size == 4
        {
            let mut m = [0.0f64; 16];
            let mut all_zero = true;
            let mut ok_all = true;
            for (i, slot) in m.iter_mut().enumerate() {
                match dna.read_f32(buf, Some(ob_st), field, i) {
                    Some(v) if v.is_finite() => {
                        if v != 0.0 {
                            all_zero = false;
                        }
                        *slot = f64::from(v);
                    }
                    _ => {
                        ok_all = false;
                        break;
                    }
                }
            }
            if ok_all && !all_zero {
                return m;
            }
        }
    }
    let lx = f64::from(dna.read_f32(buf, Some(ob_st), "loc", 0).unwrap_or(0.0));
    let ly = f64::from(dna.read_f32(buf, Some(ob_st), "loc", 1).unwrap_or(0.0));
    let lz = f64::from(dna.read_f32(buf, Some(ob_st), "loc", 2).unwrap_or(0.0));
    let (mut sx, mut sy, mut sz, ok_s) = match dna.read_f32(buf, Some(ob_st), "scale", 0) {
        Some(x) => (
            f64::from(x),
            f64::from(dna.read_f32(buf, Some(ob_st), "scale", 1).unwrap_or(0.0)),
            f64::from(dna.read_f32(buf, Some(ob_st), "scale", 2).unwrap_or(0.0)),
            true,
        ),
        None => match dna.read_f32(buf, Some(ob_st), "size", 0) {
            Some(x) => (
                f64::from(x),
                f64::from(dna.read_f32(buf, Some(ob_st), "size", 1).unwrap_or(0.0)),
                f64::from(dna.read_f32(buf, Some(ob_st), "size", 2).unwrap_or(0.0)),
                true,
            ),
            None => (1.0, 1.0, 1.0, false),
        },
    };
    if !ok_s || (sx == 0.0 && sy == 0.0 && sz == 0.0) {
        sx = 1.0;
        sy = 1.0;
        sz = 1.0;
    }
    if dna.read_int(buf, Some(ob_st), "rotmode") == Some(0)
        && let Some(qw) = dna.read_f32(buf, Some(ob_st), "quat", 0)
    {
        let qx = dna.read_f32(buf, Some(ob_st), "quat", 1).unwrap_or(0.0);
        let qy = dna.read_f32(buf, Some(ob_st), "quat", 2).unwrap_or(0.0);
        let qz = dna.read_f32(buf, Some(ob_st), "quat", 3).unwrap_or(0.0);
        let norm = f64::from(qw * qw + qx * qx + qy * qy + qz * qz).sqrt();
        if norm > 1e-8 && is_finite(norm) {
            let (nw, nx, ny, nz) = (
                f64::from(qw) / norm,
                f64::from(qx) / norm,
                f64::from(qy) / norm,
                f64::from(qz) / norm,
            );
            return [
                (1.0 - 2.0 * (ny * ny + nz * nz)) * sx,
                (2.0 * (nx * ny + nw * nz)) * sx,
                (2.0 * (nx * nz - nw * ny)) * sx,
                0.0,
                (2.0 * (nx * ny - nw * nz)) * sy,
                (1.0 - 2.0 * (nx * nx + nz * nz)) * sy,
                (2.0 * (ny * nz + nw * nx)) * sy,
                0.0,
                (2.0 * (nx * nz + nw * ny)) * sz,
                (2.0 * (ny * nz - nw * nx)) * sz,
                (1.0 - 2.0 * (nx * nx + ny * ny)) * sz,
                0.0,
                lx,
                ly,
                lz,
                1.0,
            ];
        }
    }
    let rx = f64::from(dna.read_f32(buf, Some(ob_st), "rot", 0).unwrap_or(0.0));
    let ry = f64::from(dna.read_f32(buf, Some(ob_st), "rot", 1).unwrap_or(0.0));
    let rz = f64::from(dna.read_f32(buf, Some(ob_st), "rot", 2).unwrap_or(0.0));
    let (snx, cx) = rx.sin_cos();
    let (sny, cy) = ry.sin_cos();
    let (snz, cz) = rz.sin_cos();
    [
        (cy * cz) * sx,
        (cy * snz) * sx,
        (-sny) * sx,
        0.0,
        (snx * sny * cz - cx * snz) * sy,
        (snx * sny * snz + cx * cz) * sy,
        (snx * cy) * sy,
        0.0,
        (cx * sny * cz + snx * snz) * sz,
        (cx * sny * snz - snx * cz) * sz,
        (cx * cy) * sz,
        0.0,
        lx,
        ly,
        lz,
        1.0,
    ]
}

struct BlockLookup<'a> {
    blocks: &'a [BlendBlock<'a>],
    by_old: &'a FxHashMap<u64, usize>,
    local_data: FxHashMap<u64, usize>,
    shared_uses: &'a mut FxHashMap<u64, usize>,
}

impl<'a> BlockLookup<'a> {
    fn get(&mut self, ptr: u64) -> FormatResult<Option<&'a BlendBlock<'a>>> {
        if ptr == 0 {
            return Ok(None);
        }
        if let Some(&idx) = self.local_data.get(&ptr) {
            return Ok(self.blocks.get(idx));
        }
        if let Some(&idx) = self.by_old.get(&ptr) {
            let uses = self.shared_uses.entry(ptr).or_insert(0);
            *uses += 1;
            if *uses > MAX_SHARED_DATA_BLOCK_USES {
                return Err(FormatError::from(
                    "Blender (.blend) geometry exceeds safety budget".to_owned(),
                ));
            }
            return Ok(self.blocks.get(idx));
        }
        Ok(None)
    }
}

struct CustomDataQuery<'q> {
    cd_field: &'q str,
    want_name: &'q str,
    want_type: Option<i64>,
}

fn find_custom_data_layer<'a>(
    dna: &BlendDna,
    mesh_buf: &[u8],
    lookup: &mut BlockLookup<'a>,
    query: &CustomDataQuery<'_>,
    total_layers_scanned: &mut usize,
    budget: &mut BlendBudget<'_>,
) -> FormatResult<Option<&'a [u8]>> {
    let (cd_field, want_name, want_type) = (query.cd_field, query.want_name, query.want_type);
    let (Some(mesh_st), Some(cd_st), Some(cd_layer_st)) = (
        dna.struct_by_name("Mesh"),
        dna.struct_by_name("CustomData"),
        dna.struct_by_name("CustomDataLayer"),
    ) else {
        return Ok(None);
    };
    if cd_layer_st.size == 0 || cd_st.size == 0 {
        return Ok(None);
    }
    let Some(f) = mesh_st.fields.get(cd_field) else {
        return Ok(None);
    };
    if !valid_slice_range(mesh_buf.len(), f.offset, cd_st.size) {
        return Ok(None);
    }
    let cd_buf = &mesh_buf[f.offset..f.offset + cd_st.size];
    let layers_ptr = dna.read_ptr(cd_buf, Some(cd_st), "layers");
    let tot_layer = dna.read_int(cd_buf, Some(cd_st), "totlayer").unwrap_or(0);
    let Some(layers_blk) = lookup.get(layers_ptr)? else {
        return Ok(None);
    };
    if tot_layer <= 0 {
        return Ok(None);
    }
    let limit = (tot_layer as usize).min(MAX_DNA_CUSTOM_LAYERS);
    for i in 0..limit {
        let end = (i + 1).saturating_mul(cd_layer_st.size);
        if end > layers_blk.data.len() {
            break;
        }
        *total_layers_scanned += 1;
        if *total_layers_scanned > MAX_BLEND_TOTAL_LAYERS {
            return Err(FormatError::from(
                "Blender (.blend) geometry exceeds safety budget".to_owned(),
            ));
        }
        budget.charge(1)?;
        let item = &layers_blk.data[i * cd_layer_st.size..end];
        let l_name = BlendDna::read_cstring(item, Some(cd_layer_st), "name");
        let l_type = dna.read_int(item, Some(cd_layer_st), "type");
        if (!want_name.is_empty() && l_name == want_name)
            || (want_type.is_some() && l_type == want_type)
        {
            let data_ptr = dna.read_ptr(item, Some(cd_layer_st), "data");
            if let Some(db) = lookup.get(data_ptr)? {
                return Ok(Some(db.data));
            }
        }
    }
    Ok(None)
}

fn find_attr_storage_data<'a>(
    dna: &BlendDna,
    mesh_buf: &[u8],
    lookup: &mut BlockLookup<'a>,
    want_name: &str,
    total_layers_scanned: &mut usize,
    budget: &mut BlendBudget<'_>,
) -> FormatResult<Option<&'a [u8]>> {
    let (Some(mesh_st), Some(attr_storage_st), Some(attr_st), Some(attr_arr_st)) = (
        dna.struct_by_name("Mesh"),
        dna.struct_by_name("AttributeStorage"),
        dna.struct_by_name("Attribute"),
        dna.struct_by_name("AttributeArray"),
    ) else {
        return Ok(None);
    };
    if attr_st.size == 0 || attr_storage_st.size == 0 {
        return Ok(None);
    }
    let Some(f) = mesh_st.fields.get("attribute_storage") else {
        return Ok(None);
    };
    if !valid_slice_range(mesh_buf.len(), f.offset, attr_storage_st.size) {
        return Ok(None);
    }
    let st_buf = &mesh_buf[f.offset..f.offset + attr_storage_st.size];
    let attrs_ptr = dna.read_ptr(st_buf, Some(attr_storage_st), "dna_attributes");
    let num_attrs = dna
        .read_int(st_buf, Some(attr_storage_st), "dna_attributes_num")
        .unwrap_or(0);
    let Some(attrs_blk) = lookup.get(attrs_ptr)? else {
        return Ok(None);
    };
    if num_attrs <= 0 {
        return Ok(None);
    }
    let limit = (num_attrs as usize).min(MAX_DNA_CUSTOM_LAYERS);
    for i in 0..limit {
        let end = (i + 1).saturating_mul(attr_st.size);
        if end > attrs_blk.data.len() {
            break;
        }
        *total_layers_scanned += 1;
        if *total_layers_scanned > MAX_BLEND_TOTAL_LAYERS {
            return Err(FormatError::from(
                "Blender (.blend) geometry exceeds safety budget".to_owned(),
            ));
        }
        budget.charge(1)?;
        let item = &attrs_blk.data[i * attr_st.size..end];
        let name_ptr = dna.read_ptr(item, Some(attr_st), "name");
        let Some(name_blk) = lookup.get(name_ptr)? else {
            continue;
        };
        if read_raw_cstring_bounded(name_blk.data, MAX_BLEND_ATTR_NAME_BYTES) != want_name {
            continue;
        }
        if dna
            .read_int(item, Some(attr_st), "storage_type")
            .unwrap_or(-1)
            != 0
        {
            continue;
        }
        let arr_ptr = dna.read_ptr(item, Some(attr_st), "data");
        let Some(arr_blk) = lookup.get(arr_ptr)? else {
            continue;
        };
        if arr_blk.data.len() < attr_arr_st.size {
            continue;
        }
        let raw_ptr = dna.read_ptr(arr_blk.data, Some(attr_arr_st), "data");
        if let Some(raw_blk) = lookup.get(raw_ptr)? {
            return Ok(Some(raw_blk.data));
        }
    }
    Ok(None)
}

pub fn parse_blend_native_to_glb(
    path: &Path,
    cancel: Option<&AtomicBool>,
) -> FormatResult<(Vec<u8>, String)> {
    let deadline = Instant::now() + NATIVE_BLEND_TIMEOUT;
    let _permit = acquire_native_blend_slot(deadline, cancel)?;
    let mut budget = BlendBudget::new(deadline, cancel);

    let file = File::open(path).map_err(|e| FormatError::from(safe_inspect_io_error(&e)))?;
    let raw = read_all_bounded_ctx(file, MAX_INSPECT_FILE_BYTES as usize, deadline, cancel)
        .map_err(|e| e.into_message("could not read file"))?;
    let data = decompress_blend_bytes(raw, deadline, cancel)?;
    let hdr = validate_blend_header(&data)?;
    let bo = hdr.endian;

    let mut by_old: FxHashMap<u64, usize> = FxHashMap::default();
    by_old.reserve(1024);
    let mut blocks: Vec<BlendBlock<'_>> = Vec::new();
    let mut dna_raw: Option<&[u8]> = None;
    let mut off = hdr.header_size;
    let bhead_size = if hdr.bhead8 { 32 } else { 16 + hdr.ptr_size };
    while off + bhead_size <= data.len() && blocks.len() < MAX_BLEND_BLOCKS {
        budget.charge(1)?;
        let mut code = [0u8; 4];
        code.copy_from_slice(&data[off..off + 4]);
        let mut code_len = 4usize;
        while code_len > 0 && code[code_len - 1] == 0 {
            code_len -= 1;
        }
        let (blen, old): (i64, u64) = if hdr.bhead8 {
            let o = bo.u64(&data[off + 8..off + 16]);
            let l = bo.u64(&data[off + 16..off + 24]) as i64;
            (l, o)
        } else {
            let l = i64::from(bo.u32(&data[off + 4..off + 8]) as i32);
            let o = if hdr.ptr_size == 8 {
                bo.u64(&data[off + 8..off + 16])
            } else {
                u64::from(bo.u32(&data[off + 8..off + 12]))
            };
            (l, o)
        };
        off += bhead_size;
        if &code[..code_len] == b"ENDB" {
            break;
        }
        if blen < 0
            || (blen as usize) > MAX_DECOMPRESSED_BLEND_BYTES
            || data.len() - off < (blen as usize)
        {
            return Err(FormatError::from(
                "corrupt Blender (.blend) block length".to_owned(),
            ));
        }
        let blen_u = blen as usize;
        let slice = &data[off..off + blen_u];
        off += blen_u;
        let idx = blocks.len();
        if &code[..code_len] == b"DNA1" {
            dna_raw = Some(slice);
        }
        if old != 0 {
            by_old.insert(old, idx);
        }
        blocks.push(BlendBlock {
            code,
            code_len,
            old,
            data: slice,
        });
    }
    let Some(dna_bytes) = dna_raw else {
        return Err(FormatError::from(
            "Blender (.blend) file missing DNA1 block".to_owned(),
        ));
    };
    let dna = parse_blend_dna(dna_bytes, hdr.ptr_size, bo, &mut budget)?;

    let mat_st = dna.struct_by_name("Material");
    let mesh_st = dna.struct_by_name("Mesh");
    let ob_st = dna.struct_by_name("Object");
    let mvert_st = dna.struct_by_name("MVert");
    let mpoly_st = dna.struct_by_name("MPoly");
    let mloop_st = dna.struct_by_name("MLoop");

    let mut materials: FxHashMap<u64, BlendMaterial> = FxHashMap::default();
    if let Some(mst) = mat_st {
        for blk in &blocks {
            if blk.code_str() != b"MA" {
                continue;
            }
            budget.charge(1)?;
            let mut r = dna.read_f32(blk.data, Some(mst), "r", 0).unwrap_or(0.0);
            let mut g = dna.read_f32(blk.data, Some(mst), "g", 0).unwrap_or(0.0);
            let mut b = dna.read_f32(blk.data, Some(mst), "b", 0).unwrap_or(0.0);
            let met = dna
                .read_f32(blk.data, Some(mst), "metallic", 0)
                .unwrap_or(0.0);
            let rough = match dna.read_f32(blk.data, Some(mst), "roughness", 0) {
                Some(v) if v > 0.0 => v,
                _ => 0.55,
            };
            if r == 0.0 && g == 0.0 && b == 0.0 {
                r = 0.72;
                g = 0.74;
                b = 0.78;
            }
            let mut name = dna.read_id_name(blk.data, Some(mst));
            if name.is_empty() {
                "Material".clone_into(&mut name);
            }
            materials.insert(
                blk.old,
                BlendMaterial {
                    name,
                    color: [
                        clamp_f32(r, 0.0, 1.0),
                        clamp_f32(g, 0.0, 1.0),
                        clamp_f32(b, 0.0, 1.0),
                    ],
                    metallic: clamp_f32(met, 0.0, 1.0),
                    roughness: clamp_f32(rough, 0.05, 1.0),
                },
            );
        }
    }

    let mut meshes: FxHashMap<u64, BlendMeshData> = FxHashMap::default();
    let mut mesh_order: Vec<u64> = Vec::new();
    let mut total_layers_scanned = 0usize;
    let mut total_unique_verts = 0usize;
    let mut total_unique_tris = 0usize;
    let mut total_corner_visits = 0usize;
    let mut total_corner_reads = 0usize;
    let mut parsed_meshes = 0usize;
    let mut shared_uses: FxHashMap<u64, usize> = FxHashMap::default();

    if let Some(m_st) = mesh_st {
        for (blk_idx, blk) in blocks.iter().enumerate() {
            if blk.code_str() != b"ME" {
                continue;
            }
            budget.check_ctx()?;
            parsed_meshes += 1;
            if parsed_meshes > MAX_BLEND_MESHES {
                return Err(FormatError::from(
                    "Blender (.blend) geometry exceeds safety budget".to_owned(),
                ));
            }
            budget.charge(1)?;
            let mut local_data: FxHashMap<u64, usize> = FxHashMap::default();
            local_data.reserve(16);
            let mut j = blk_idx + 1;
            while j < blocks.len() && blocks[j].code_str() == b"DATA" {
                budget.charge(1)?;
                if blocks[j].old != 0 {
                    local_data.insert(blocks[j].old, j);
                }
                j += 1;
            }
            let mut lookup = BlockLookup {
                blocks: &blocks,
                by_old: &by_old,
                local_data,
                shared_uses: &mut shared_uses,
            };
            let tot_vert_i = dna.read_int(blk.data, Some(m_st), "totvert").unwrap_or(0);
            let tot_poly_i = dna.read_int(blk.data, Some(m_st), "totpoly").unwrap_or(0);
            let tot_loop_i = dna.read_int(blk.data, Some(m_st), "totloop").unwrap_or(0);
            if tot_vert_i <= 0 || tot_poly_i < 0 || tot_loop_i < 0 {
                continue;
            }
            let tot_vert = tot_vert_i as usize;
            let tot_poly = tot_poly_i as usize;
            let tot_loop = tot_loop_i as usize;
            if tot_vert > MAX_BLEND_VERTICES
                || total_unique_verts.saturating_add(tot_vert) > MAX_BLEND_VERTICES
            {
                return Err(FormatError::from(
                    "Blender (.blend) geometry exceeds vertex budget".to_owned(),
                ));
            }
            if tot_poly > MAX_BLEND_TRIANGLES || tot_loop > MAX_BLEND_CORNER_VISITS {
                return Err(FormatError::from(
                    "Blender (.blend) geometry exceeds triangle budget".to_owned(),
                ));
            }
            if tot_poly == 0 || tot_loop == 0 {
                continue;
            }
            if total_corner_reads.saturating_add(tot_loop) > MAX_BLEND_CORNER_VISITS {
                return Err(FormatError::from(
                    "Blender (.blend) geometry exceeds safety budget".to_owned(),
                ));
            }
            budget.charge(tot_vert.saturating_add(tot_loop))?;
            total_unique_verts += tot_vert;
            total_corner_reads += tot_loop;

            let mut verts = Vec::with_capacity(tot_vert);
            let mut pos_raw = find_attr_storage_data(
                &dna,
                blk.data,
                &mut lookup,
                "position",
                &mut total_layers_scanned,
                &mut budget,
            )?;
            if pos_raw.is_none() {
                pos_raw = find_custom_data_layer(
                    &dna,
                    blk.data,
                    &mut lookup,
                    &CustomDataQuery {
                        cd_field: "vdata",
                        want_name: "position",
                        want_type: None,
                    },
                    &mut total_layers_scanned,
                    &mut budget,
                )?;
            }
            if let Some(raw_p) = pos_raw
                && raw_p.len() / 12 >= tot_vert
            {
                for i in 0..tot_vert {
                    let base = i * 12;
                    let x = f32::from_bits(bo.u32(&raw_p[base..base + 4]));
                    let y = f32::from_bits(bo.u32(&raw_p[base + 4..base + 8]));
                    let z = f32::from_bits(bo.u32(&raw_p[base + 8..base + 12]));
                    if !x.is_finite() || !y.is_finite() || !z.is_finite() {
                        return Err(FormatError::from(
                            "model contains non-finite vertex coordinates".to_owned(),
                        ));
                    }
                    verts.push([x, y, z]);
                }
            } else if let Some(mv_st) = mvert_st
                && mv_st.size > 0
            {
                let mv_ptr = dna.read_ptr(blk.data, Some(m_st), "mvert");
                if let Some(mv_blk) = lookup.get(mv_ptr)?
                    && mv_blk.data.len() / mv_st.size >= tot_vert
                {
                    for i in 0..tot_vert {
                        let item = &mv_blk.data[i * mv_st.size..(i + 1) * mv_st.size];
                        let x = dna.read_f32(item, Some(mv_st), "co", 0).unwrap_or(0.0);
                        let y = dna.read_f32(item, Some(mv_st), "co", 1).unwrap_or(0.0);
                        let z = dna.read_f32(item, Some(mv_st), "co", 2).unwrap_or(0.0);
                        if !x.is_finite() || !y.is_finite() || !z.is_finite() {
                            return Err(FormatError::from(
                                "model contains non-finite vertex coordinates".to_owned(),
                            ));
                        }
                        verts.push([x, y, z]);
                    }
                }
            }
            if verts.is_empty() {
                continue;
            }

            let mut corner_verts: Vec<i32> = Vec::new();
            let mut cv_raw = find_attr_storage_data(
                &dna,
                blk.data,
                &mut lookup,
                ".corner_vert",
                &mut total_layers_scanned,
                &mut budget,
            )?;
            if cv_raw.is_none() {
                cv_raw = find_custom_data_layer(
                    &dna,
                    blk.data,
                    &mut lookup,
                    &CustomDataQuery {
                        cd_field: "ldata",
                        want_name: ".corner_vert",
                        want_type: None,
                    },
                    &mut total_layers_scanned,
                    &mut budget,
                )?;
            }
            if let Some(raw_c) = cv_raw
                && raw_c.len() / 4 >= tot_loop
            {
                corner_verts.reserve(tot_loop);
                for i in 0..tot_loop {
                    corner_verts.push(bo.u32(&raw_c[i * 4..i * 4 + 4]) as i32);
                }
            } else if let Some(ml_st) = mloop_st
                && ml_st.size > 0
            {
                let ml_ptr = dna.read_ptr(blk.data, Some(m_st), "mloop");
                if let Some(ml_blk) = lookup.get(ml_ptr)?
                    && ml_blk.data.len() / ml_st.size >= tot_loop
                {
                    corner_verts.reserve(tot_loop);
                    if let Some(vf) = ml_st.fields.get("v")
                        && vf.elem_size == 4
                        && valid_slice_range(ml_st.size, vf.offset, 4)
                    {
                        for i in 0..tot_loop {
                            let p = i * ml_st.size + vf.offset;
                            corner_verts.push(bo.u32(&ml_blk.data[p..p + 4]) as i32);
                        }
                    } else {
                        for i in 0..tot_loop {
                            let v_idx = dna
                                .read_int(
                                    &ml_blk.data[i * ml_st.size..(i + 1) * ml_st.size],
                                    Some(ml_st),
                                    "v",
                                )
                                .unwrap_or(0);
                            corner_verts.push(v_idx as i32);
                        }
                    }
                }
            }

            let mut indices: Vec<u32> = Vec::new();
            let mut add_poly =
                |start: i64, count: i64, budget: &mut BlendBudget<'_>| -> FormatResult<()> {
                    total_corner_visits += 1;
                    if total_corner_visits > MAX_BLEND_CORNER_VISITS {
                        return Err(FormatError::from(
                            "Blender (.blend) geometry exceeds triangle budget".to_owned(),
                        ));
                    }
                    budget.charge(1)?;
                    if count < 3 || start < 0 {
                        return Ok(());
                    }
                    let start_u = start as usize;
                    let count_u = count as usize;
                    if start_u > corner_verts.len() || corner_verts.len() - start_u < count_u {
                        return Ok(());
                    }
                    if total_corner_visits.saturating_add(count_u) > MAX_BLEND_CORNER_VISITS {
                        return Err(FormatError::from(
                            "Blender (.blend) geometry exceeds triangle budget".to_owned(),
                        ));
                    }
                    budget.charge(count_u)?;
                    total_corner_visits += count_u - 1;
                    let i0 = corner_verts[start_u];
                    if i0 < 0 || (i0 as usize) >= verts.len() {
                        return Ok(());
                    }
                    for k in 1..(count_u - 1) {
                        let ia = corner_verts[start_u + k];
                        let ib = corner_verts[start_u + k + 1];
                        if ia < 0
                            || (ia as usize) >= verts.len()
                            || ib < 0
                            || (ib as usize) >= verts.len()
                        {
                            continue;
                        }
                        total_unique_tris += 1;
                        if total_unique_tris > MAX_BLEND_TRIANGLES {
                            return Err(FormatError::from(
                                "Blender (.blend) geometry exceeds triangle budget".to_owned(),
                            ));
                        }
                        indices.push(i0 as u32);
                        indices.push(ia as u32);
                        indices.push(ib as u32);
                    }
                    Ok(())
                };

            let mut poly_off_ptr = dna.read_ptr(blk.data, Some(m_st), "poly_offset_indices");
            if poly_off_ptr == 0 {
                poly_off_ptr = dna.read_ptr(blk.data, Some(m_st), "face_offset_indices");
            }
            if let Some(po_blk) = lookup.get(poly_off_ptr)?
                && po_blk.data.len() / 4 > tot_poly
            {
                for p in 0..tot_poly {
                    let s0 = i64::from(bo.u32(&po_blk.data[p * 4..p * 4 + 4]) as i32);
                    let s1 = i64::from(bo.u32(&po_blk.data[(p + 1) * 4..(p + 1) * 4 + 4]) as i32);
                    add_poly(s0, s1.saturating_sub(s0), &mut budget)?;
                }
            } else if let Some(mp_st) = mpoly_st
                && mp_st.size > 0
            {
                let mp_ptr = dna.read_ptr(blk.data, Some(m_st), "mpoly");
                if let Some(mp_blk) = lookup.get(mp_ptr)?
                    && mp_blk.data.len() / mp_st.size >= tot_poly
                {
                    for p in 0..tot_poly {
                        let item = &mp_blk.data[p * mp_st.size..(p + 1) * mp_st.size];
                        let ls = dna.read_int(item, Some(mp_st), "loopstart").unwrap_or(0);
                        let tl = dna.read_int(item, Some(mp_st), "totloop").unwrap_or(0);
                        add_poly(ls, tl, &mut budget)?;
                    }
                }
            }
            if indices.is_empty() {
                continue;
            }
            let mut mat_ptr = 0u64;
            let mat_arr_ptr = dna.read_ptr(blk.data, Some(m_st), "mat");
            if mat_arr_ptr != 0
                && let Some(ma_blk) = lookup.get(mat_arr_ptr)?
                && ma_blk.data.len() >= hdr.ptr_size
            {
                mat_ptr = if hdr.ptr_size == 8 {
                    bo.u64(&ma_blk.data[..8])
                } else {
                    u64::from(bo.u32(&ma_blk.data[..4]))
                };
            }
            let mut m_name = dna.read_id_name(blk.data, Some(m_st));
            if m_name.is_empty() {
                "Mesh".clone_into(&mut m_name);
            }
            if !meshes.contains_key(&blk.old) {
                mesh_order.push(blk.old);
            }
            meshes.insert(
                blk.old,
                BlendMeshData {
                    name: m_name,
                    verts,
                    indices,
                    mat_ptr,
                },
            );
        }
    }

    let mut mat_list: Vec<BlendMaterial> = Vec::new();
    let mut mat_index_by_ptr: FxHashMap<u64, usize> = FxHashMap::default();
    let mut resolve_mat = |ptr: u64| -> Option<usize> {
        if ptr == 0 {
            return None;
        }
        if let Some(&idx) = mat_index_by_ptr.get(&ptr) {
            return Some(idx);
        }
        let m = materials.get(&ptr)?;
        let idx = mat_list.len();
        mat_list.push(m.clone());
        mat_index_by_ptr.insert(ptr, idx);
        Some(idx)
    };

    let mut glb_meshes: Vec<GlbMeshInput> = Vec::new();
    let mut emitted_verts = 0usize;
    let mut emitted_tris = 0usize;
    let mut emitted_bin_bytes = 0usize;
    let mut reserve_mesh_budget = |v_count: usize, idx_count: usize| -> FormatResult<()> {
        if v_count == 0 || idx_count == 0 {
            return Ok(());
        }
        if emitted_verts.saturating_add(v_count) > MAX_BLEND_VERTICES {
            return Err(FormatError::from(
                "Blender (.blend) geometry exceeds vertex budget".to_owned(),
            ));
        }
        let tris = idx_count / 3;
        if emitted_tris.saturating_add(tris) > MAX_BLEND_TRIANGLES {
            return Err(FormatError::from(
                "Blender (.blend) geometry exceeds triangle budget".to_owned(),
            ));
        }
        let bin_need = v_count
            .saturating_mul(12)
            .saturating_add(idx_count.saturating_mul(4))
            .saturating_add(16);
        if emitted_bin_bytes.saturating_add(bin_need) > MAX_BLEND_GLB_BIN_BYTES {
            return Err(FormatError::from(format!(
                "file exceeds {} MiB limit",
                MAX_INSPECT_FILE_BYTES >> 20
            )));
        }
        emitted_verts += v_count;
        emitted_tris += tris;
        emitted_bin_bytes += bin_need;
        Ok(())
    };

    let mut used_mesh: FxHashSet<u64> = FxHashSet::default();
    if let Some(o_st) = ob_st {
        for blk in &blocks {
            if blk.code_str() != b"OB" || glb_meshes.len() >= MAX_BLEND_OBJECTS {
                continue;
            }
            budget.check_ctx()?;
            if dna.read_int(blk.data, Some(o_st), "type").unwrap_or(0) != 1 {
                continue;
            }
            let data_ptr = dna.read_ptr(blk.data, Some(o_st), "data");
            let Some(md) = meshes.get(&data_ptr) else {
                continue;
            };
            used_mesh.insert(data_ptr);
            reserve_mesh_budget(md.verts.len(), md.indices.len())?;
            budget.charge(md.verts.len())?;
            let xform = read_blender_object_matrix(&dna, blk.data, o_st);
            let mut pos = Vec::with_capacity(md.verts.len() * 3);
            for v in &md.verts {
                let w = apply_mat4(xform, [f64::from(v[0]), f64::from(v[1]), f64::from(v[2])]);
                let (px, py, pz) = (w[0] as f32, w[1] as f32, w[2] as f32);
                if !is_finite_vec3(w) || !px.is_finite() || !py.is_finite() || !pz.is_finite() {
                    return Err(FormatError::from(
                        "model contains non-finite vertex coordinates".to_owned(),
                    ));
                }
                pos.push(px);
                pos.push(py);
                pos.push(pz);
            }
            let mut ob_name = dna.read_id_name(blk.data, Some(o_st));
            if ob_name.is_empty() {
                ob_name.clone_from(&md.name);
            }
            glb_meshes.push(GlbMeshInput {
                name: ob_name,
                positions: pos,
                indices: md.indices.clone(),
                mat_index: resolve_mat(md.mat_ptr),
            });
        }
    }
    for ptr in mesh_order {
        if used_mesh.contains(&ptr) || glb_meshes.len() >= MAX_BLEND_OBJECTS {
            continue;
        }
        let Some(md) = meshes.get(&ptr) else { continue };
        budget.check_ctx()?;
        reserve_mesh_budget(md.verts.len(), md.indices.len())?;
        budget.charge(md.verts.len())?;
        let mut pos = Vec::with_capacity(md.verts.len() * 3);
        for v in &md.verts {
            pos.push(v[0]);
            pos.push(v[1]);
            pos.push(v[2]);
        }
        glb_meshes.push(GlbMeshInput {
            name: md.name.clone(),
            positions: pos,
            indices: md.indices.clone(),
            mat_index: resolve_mat(md.mat_ptr),
        });
    }
    if glb_meshes.is_empty() {
        return Err(FormatError::from(
            "Blender (.blend) file contains no mesh geometry".to_owned(),
        ));
    }
    let glb_bytes = encode_meshes_to_glb(&glb_meshes, &mat_list)?;
    Ok((glb_bytes, hdr.version))
}
