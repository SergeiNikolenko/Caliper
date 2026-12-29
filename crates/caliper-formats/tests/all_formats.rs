//! Comprehensive integration tests covering all 47 supported extensions (38 formats),
//! manifold/winding geometry, security budgets, companion confinement, and public sanitization.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::fs;
use std::io::Write as _;
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use caliper_formats::{
    FILE_ENTRYPOINT_EXTENSIONS, SUPPORTED_EXTENSIONS, Summary, format_of, inspect_file_with_cancel,
    is_supported, sanitize_model_text,
};
use crc32fast::Hasher as Crc32;
use flate2::Compression;
use flate2::write::ZlibEncoder;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

fn inspect_file(path: impl AsRef<Path>) -> Result<Summary, caliper_formats::FormatError> {
    inspect_file_with_cancel(path, None)
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
}

fn temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("caliper-fmt-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn write_binary_stl_cube(
    path: &Path,
    flip_one: bool,
    invert_all: bool,
    offset: [f32; 3],
    size: f32,
) {
    let [ox, oy, oz] = offset;
    let s = size;
    let v = [
        [ox, oy, oz],
        [ox + s, oy, oz],
        [ox + s, oy + s, oz],
        [ox, oy + s, oz],
        [ox, oy, oz + s],
        [ox + s, oy, oz + s],
        [ox + s, oy + s, oz + s],
        [ox, oy + s, oz + s],
    ];
    let mut tris = vec![
        (v[0], v[2], v[1]),
        (v[0], v[3], v[2]),
        (v[4], v[5], v[6]),
        (v[4], v[6], v[7]),
        (v[0], v[1], v[5]),
        (v[0], v[5], v[4]),
        (v[2], v[3], v[7]),
        (v[2], v[7], v[6]),
        (v[0], v[4], v[7]),
        (v[0], v[7], v[3]),
        (v[1], v[2], v[6]),
        (v[1], v[6], v[5]),
    ];
    if invert_all {
        for tri in &mut tris {
            std::mem::swap(&mut tri.1, &mut tri.2);
        }
    }
    if flip_one {
        let tmp = tris[0].1;
        tris[0].1 = tris[0].2;
        tris[0].2 = tmp;
    }
    let mut buf = vec![0u8; 84 + tris.len() * 50];
    buf[80..84].copy_from_slice(&(tris.len() as u32).to_le_bytes());
    for (idx, (a, b, c)) in tris.iter().enumerate() {
        let base = 84 + idx * 50;
        for (vi, pt) in [a, b, c].iter().enumerate() {
            let off = base + 12 + vi * 12;
            buf[off..off + 4].copy_from_slice(&pt[0].to_le_bytes());
            buf[off + 4..off + 8].copy_from_slice(&pt[1].to_le_bytes());
            buf[off + 8..off + 12].copy_from_slice(&pt[2].to_le_bytes());
        }
    }
    assert!(fs::write(path, buf).is_ok());
}

fn build_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(path);
    assert!(file.is_ok());
    let Ok(file) = file else { return };
    let mut zw = ZipWriter::new(file);
    let opts = SimpleFileOptions::default();
    for (name, data) in entries {
        assert!(zw.start_file(*name, opts).is_ok());
        assert!(zw.write_all(data).is_ok());
    }
    assert!(zw.finish().is_ok());
}

fn build_bgcode(gcode_text: &str, compress_zlib: bool, meatpack_no_spaces: bool) -> Vec<u8> {
    let mut payload = Vec::new();
    let encoding: u16 = if meatpack_no_spaces {
        // MeatPack: enable packing (251) + no-spaces (247), then pack pairs of literal bytes via 0xFF.
        payload.extend_from_slice(&[0xFF, 0xFF, 251, 0xFF, 0xFF, 247]);
        let bytes = gcode_text.as_bytes();
        let mut idx = 0usize;
        while idx < bytes.len() {
            if idx + 1 < bytes.len() {
                payload.push(0xFF);
                payload.push(bytes[idx]);
                payload.push(bytes[idx + 1]);
                idx += 2;
            } else {
                // Low nibble 0xF (literal) + high nibble 12 (newline)
                payload.push(0xCF);
                payload.push(bytes[idx]);
                idx += 1;
            }
        }
        1
    } else {
        payload.extend_from_slice(gcode_text.as_bytes());
        0
    };
    let uncomp_len = payload.len() as u32;
    let (comp_type, block_data) = if compress_zlib {
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::default());
        assert!(enc.write_all(&payload).is_ok());
        let Ok(compressed) = enc.finish() else {
            return Vec::new();
        };
        (1u16, compressed)
    } else {
        (0u16, payload)
    };

    let mut out = Vec::new();
    out.extend_from_slice(b"GCDE");
    out.extend_from_slice(&1u32.to_le_bytes()); // version 1
    out.extend_from_slice(&1u16.to_le_bytes()); // CRC32 checksum

    let block_start = out.len();
    out.extend_from_slice(&1u16.to_le_bytes()); // block_type = GCode (1)
    out.extend_from_slice(&comp_type.to_le_bytes());
    out.extend_from_slice(&uncomp_len.to_le_bytes());
    if comp_type != 0 {
        out.extend_from_slice(&(block_data.len() as u32).to_le_bytes());
    }
    out.extend_from_slice(&encoding.to_le_bytes()); // block params (2 bytes for GCode)
    out.extend_from_slice(&block_data);

    let mut crc = Crc32::new();
    crc.update(&out[block_start..]);
    out.extend_from_slice(&crc.finalize().to_le_bytes());
    out
}

#[test]
fn extension_catalog_covers_all_47_extensions_38_formats_and_rejects_xyz_asc() {
    assert_eq!(FILE_ENTRYPOINT_EXTENSIONS.len(), 43);
    assert_eq!(SUPPORTED_EXTENSIONS.len(), 47);

    let mut formats = HashSet::new();
    for ext in SUPPORTED_EXTENSIONS {
        let fake = format!("sample{ext}");
        assert!(is_supported(&fake), "expected supported: {ext}");
        let fmt = format_of(&fake);
        assert!(!fmt.is_empty(), "empty format for {ext}");
        formats.insert(fmt);
    }
    assert_eq!(
        formats.len(),
        38,
        "expected 38 distinct formats, got {formats:?}"
    );

    for non_entry in [".g", ".js", ".xml", ".csv"] {
        assert!(!FILE_ENTRYPOINT_EXTENSIONS.contains(&non_entry));
        assert!(SUPPORTED_EXTENSIONS.contains(&non_entry));
    }
    assert!(!is_supported("cloud.xyz"));
    assert!(!is_supported("cloud.asc"));
    assert!(!is_supported("notes.txt"));
}

#[test]
fn inspect_bundled_fixtures_and_testdata() -> Result<(), Box<dyn std::error::Error>> {
    let root = repo_root();
    let cube = inspect_file(root.join("plugin/assets/examples/calibration-cube.stl"))?;
    assert_eq!(cube.format, "stl");
    assert!(cube.triangles > 0);
    assert!(cube.volume_cm3.is_some_and(|v| v > 0.0));
    assert!(
        cube.manifold
            .as_ref()
            .is_some_and(|m| m.watertight == Some(true))
    );

    let dovetail = inspect_file(root.join("plugin/assets/examples/dovetail-assembly.3mf"))?;
    assert_eq!(dovetail.format, "3mf");
    assert!(dovetail.triangles > 0);
    assert_ne!(dovetail.parts.len(), 0);

    let hollow = inspect_file(root.join("testdata/hollow-box.stl"))?;
    assert_eq!(hollow.format, "stl");
    assert!(hollow.volume_cm3.is_some_and(|v| v > 0.0));

    let arch = inspect_file(root.join("testdata/overhang-arch.stl"))?;
    assert_eq!(arch.format, "stl");
    assert!(arch.triangles > 0);

    let glb = inspect_file(root.join("testdata/sample-block.glb"))?;
    assert_eq!(glb.format, "glb");
    assert!(glb.triangles > 0);

    let draco = inspect_file(root.join("testdata/sample-draco.glb"))?;
    assert_eq!(draco.format, "glb");

    let step = inspect_file(root.join("testdata/sample-block.step"))?;
    assert_eq!(step.format, "step");
    assert!(step.provisional);
    assert!(step.cad.is_some());

    let obj = inspect_file(root.join("testdata/sample-bracket.obj"))?;
    assert_eq!(obj.format, "obj");
    assert!(obj.companions.iter().any(|c| {
        Path::new(c)
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("mtl"))
    }));

    let rhino = inspect_file(root.join("testdata/sample-cube.3dm"))?;
    assert_eq!(rhino.format, "3dm");
    assert!(rhino.provisional);

    let ply = inspect_file(root.join("testdata/sample-scan.ply"))?;
    assert_eq!(ply.format, "ply");
    assert!(ply.vertices > 0);

    let blend = inspect_file(root.join("testdata/sample-scene.blend"))?;
    assert_eq!(blend.format, "blend");
    assert_eq!(blend.stream_format, "glb");
    assert_ne!(blend.stream_bytes.len(), 0);
    assert!(blend.triangles > 0);

    let usda = inspect_file(root.join("testdata/sample-scene.usda"))?;
    assert_eq!(usda.format, "usda");
    assert!(usda.provisional);

    Ok(())
}

#[test]
fn manifold_winding_and_inverted_shell_checks() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("winding");
    let good = dir.join("good.stl");
    write_binary_stl_cube(&good, false, false, [0.0, 0.0, 0.0], 10.0);
    let s_good = inspect_file(&good)?;
    assert!(
        s_good
            .manifold
            .as_ref()
            .is_some_and(|m| m.watertight == Some(true) && m.inverted_winding != Some(true))
    );
    assert!(s_good.volume_cm3.is_some_and(|v| (v - 1.0).abs() < 0.02));

    let flipped = dir.join("flipped.stl");
    write_binary_stl_cube(&flipped, true, false, [0.0, 0.0, 0.0], 10.0);
    let s_flip = inspect_file(&flipped)?;
    assert!(
        s_flip
            .manifold
            .as_ref()
            .is_some_and(|m| m.watertight == Some(false) && m.inverted_winding == Some(true))
    );
    assert!(s_flip.volume_cm3.is_none());

    let inverted = dir.join("inverted.stl");
    write_binary_stl_cube(&inverted, false, true, [0.0, 0.0, 0.0], 10.0);
    let s_inv = inspect_file(&inverted)?;
    assert!(s_inv.volume_cm3.is_none());

    // Non-finite STL must be rejected
    let nan_stl = dir.join("nan.stl");
    let mut bad = vec![0u8; 84 + 50];
    bad[80..84].copy_from_slice(&1u32.to_le_bytes());
    bad[96..100].copy_from_slice(&f32::NAN.to_le_bytes());
    fs::write(&nan_stl, bad).map_err(|e| e.to_string())?;
    assert!(inspect_file(&nan_stl).is_err());

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn all_additional_3d_formats_and_bug_fixes() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("all-fmts");

    // 1. AMF (XML)
    let amf = dir.join("box.amf");
    fs::write(
        &amf,
        r#"<?xml version="1.0"?><amf unit="millimeter"><object id="0"><mesh><vertices><vertex><coordinates><x>0</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>10</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>0</x><y>10</y><z>0</z></coordinates></vertex></vertices><volume><triangle><v1>0</v1><v2>1</v2><v3>2</v3></triangle></volume></mesh></object></amf>"#,
    )
    .map_err(|e| e.to_string())?;
    let s_amf = inspect_file(&amf)?;
    assert_eq!(s_amf.format, "amf");
    assert_eq!(s_amf.triangles, 1);

    // 2. OFF
    let off = dir.join("tri.off");
    fs::write(&off, "OFF\n3 1 0\n0 0 0\n10 0 0\n0 10 0\n3 0 1 2\n").map_err(|e| e.to_string())?;
    let s_off = inspect_file(&off)?;
    assert_eq!(s_off.format, "off");
    assert_eq!(s_off.triangles, 1);

    // 3. DAE with companion texture (verifies Bug #1 fix: VerifiedCompanions populated!)
    let tex = dir.join("albedo.png");
    fs::write(&tex, b"PNGDATA").map_err(|e| e.to_string())?;
    let dae = dir.join("scene.dae");
    fs::write(
        &dae,
        r#"<?xml version="1.0"?><COLLADA><library_images><image id="i1"><init_from>albedo.png</init_from></image></library_images><library_materials><material id="m1" name="Steel"/></library_materials><library_geometries><geometry id="g1"/></library_geometries></COLLADA>"#,
    )
    .map_err(|e| e.to_string())?;
    let s_dae = inspect_file(&dae)?;
    assert_eq!(s_dae.format, "dae");
    assert_eq!(s_dae.companions, vec!["albedo.png".to_owned()]);
    assert_eq!(s_dae.verified_companions.len(), 1);
    assert_eq!(s_dae.verified_companions[0].rel_path, "albedo.png");

    // 4. WRL with companion texture (also verifies Bug #1 fix!)
    let wrl = dir.join("scene.wrl");
    fs::write(
        &wrl,
        "#VRML V2.0 utf8\nShape { appearance Appearance { texture ImageTexture { url \"albedo.png\" } } }\n",
    )
    .map_err(|e| e.to_string())?;
    let s_wrl = inspect_file(&wrl)?;
    assert_eq!(s_wrl.format, "wrl");
    assert_eq!(s_wrl.companions, vec!["albedo.png".to_owned()]);
    assert_eq!(s_wrl.verified_companions.len(), 1);

    // 5. KMZ archive containing DAE
    let kmz = dir.join("model.kmz");
    build_zip(&kmz, &[("models/scene.dae", b"<COLLADA/>")]);
    assert_eq!(inspect_file(&kmz)?.format, "kmz");

    // 6. X3D
    let x3d = dir.join("shape.x3d");
    fs::write(
        &x3d,
        r#"<?xml version="1.0"?><X3D><Scene><Shape/></Scene></X3D>"#,
    )
    .map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&x3d)?.format, "x3d");

    // 7. FBX ASCII
    let fbx = dir.join("mesh.fbx");
    fs::write(&fbx, "; FBX 7.4.0 project file\nObjects: {\n}\n").map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&fbx)?.format, "fbx");

    // 8. 3DS
    let s3ds = dir.join("mesh.3ds");
    fs::write(&s3ds, [0x4Du8, 0x4D, 0x06, 0x00, 0x00, 0x00]).map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&s3ds)?.format, "3ds");

    // 9. LWO
    let lwo = dir.join("mesh.lwo");
    fs::write(&lwo, b"FORM\x00\x00\x00\x04LWO2").map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&lwo)?.format, "lwo");

    // 10. VTK
    let vtk = dir.join("mesh.vtk");
    fs::write(
        &vtk,
        "# vtk DataFile Version 3.0\ntest\nASCII\nDATASET POLYDATA\n",
    )
    .map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&vtk)?.format, "vtk");

    // 11. VOX
    let vox = dir.join("cube.vox");
    fs::write(&vox, b"VOX \x96\x00\x00\x00").map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&vox)?.format, "vox");

    // 12. PCD
    let pcd = dir.join("cloud.pcd");
    fs::write(
        &pcd,
        "# .PCD v0.7\nFIELDS x y z rgb\nPOINTS 2\nDATA ascii\n0 0 0 0\n1 1 1 0\n",
    )
    .map_err(|e| e.to_string())?;
    let s_pcd = inspect_file(&pcd)?;
    assert_eq!(s_pcd.format, "pcd");
    assert!(s_pcd.point_cloud);
    assert!(s_pcd.has_vertex_colors);

    // 13. PTS
    let pts = dir.join("cloud.pts");
    fs::write(&pts, "2\n0 0 0\n10 20 30\n").map_err(|e| e.to_string())?;
    let s_pts = inspect_file(&pts)?;
    assert_eq!(s_pts.format, "pts");
    assert_eq!(s_pts.vertices, 2);

    // 14. BVH
    let bvh = dir.join("rig.bvh");
    fs::write(
        &bvh,
        "HIERARCHY\nROOT Hips\n{\n  JOINT Spine\n  {\n  }\n}\nMOTION\nFrames: 10\nFrame Time: 0.033\n",
    )
    .map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&bvh)?.format, "bvh");

    // 15. BREP
    let brep = dir.join("solid.brep");
    fs::write(&brep, "DBRep_DrawableShape\nCASCADE Topology V1\n").map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&brep)?.format, "brep");

    // 16. IGES (valid 80-col records)
    let iges = dir.join("part.igs");
    let pad80 = |content: &str, sec: char, seq: usize| format!("{content:<72}{sec}{seq:>7}\n");
    let igs_data = format!(
        "{}{}{}{}{}",
        pad80("Start section", 'S', 1),
        pad80("1H,,1H;,", 'G', 1),
        pad80(
            "     110       1       0       0       0       0       0       000000000",
            'D',
            1
        ),
        pad80("110,0.,0.,0.,10.,0.,0.;", 'P', 1),
        pad80("S0000001G0000001D0000001P0000001", 'T', 1)
    );
    fs::write(&iges, igs_data).map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&iges)?.format, "iges");

    // 17. DXF
    let dxf = dir.join("plate.dxf");
    fs::write(
        &dxf,
        "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\nCUT\n10\n0\n20\n0\n11\n100\n21\n50\n0\nENDSEC\n0\nEOF\n",
    )
    .map_err(|e| e.to_string())?;
    let s_dxf = inspect_file(&dxf)?;
    assert_eq!(s_dxf.format, "dxf");
    assert_eq!(s_dxf.dimensions_mm, Some([100.0, 50.0, 0.0]));

    // 18. G-code + Bug #2 deterministic sorted feature order
    let gcode = dir.join("print.gcode");
    let gcode_src = "; generated by OrcaSlicer 2.1.0\n;TYPE:Support\nG1 X0 Y0 Z0.2 E0\nG1 X10 Y0 E1\n;TYPE:Outer wall\nG1 X10 Y10 E2\n;TYPE:Internal infill\nG1 X0 Y10 E3\n";
    fs::write(&gcode, gcode_src).map_err(|e| e.to_string())?;
    let s_gc = inspect_file(&gcode)?;
    assert_eq!(s_gc.format, "gcode");
    let feats = &s_gc.print.as_ref().map(|p| &p.features);
    assert!(feats.is_some());
    if let Some(list) = feats {
        let names: Vec<&str> = list.iter().map(|f| f.name.as_str()).collect();
        let mut sorted = names.clone();
        sorted.sort_unstable();
        assert_eq!(
            names, sorted,
            "G-code features must be deterministically sorted"
        );
    }

    // 19. BGCode (CRC32 + zlib + MeatPack)
    let bgc = dir.join("part.bgcode");
    let bgc_bytes = build_bgcode(gcode_src, true, true);
    fs::write(&bgc, &bgc_bytes).map_err(|e| e.to_string())?;
    let s_bgc = inspect_file(&bgc)?;
    assert_eq!(s_bgc.format, "bgcode");
    assert_eq!(s_bgc.stream_format, "gcode");
    assert_ne!(s_bgc.stream_bytes.len(), 0);

    // Corrupt CRC32 must fail
    let mut bad_crc = bgc_bytes;
    if let Some(last) = bad_crc.last_mut() {
        *last ^= 0xFF;
    }
    let bgc_bad = dir.join("bad.bgcode");
    fs::write(&bgc_bad, bad_crc).map_err(|e| e.to_string())?;
    assert!(inspect_file(&bgc_bad).is_err());

    // 20. Bazis JS + companion CSV + XML + standalone CSV + binary diagnostic
    let bjs = dir.join("cabinet.bscript");
    fs::write(
        &bjs,
        "// ЛДСП 16 мм Дуб Сонома\nBeginBlock('Корпус');\nvar p = AddVertPanel(0, 0, 500, 720, 0);\np.Name = 'Боковина левая';\nEndBlock();\n",
    )
    .map_err(|e| e.to_string())?;
    let s_bjs = inspect_file(&bjs)?;
    assert_eq!(s_bjs.format, "bazis-script");
    assert!(s_bjs.furniture.as_ref().is_some_and(|f| f.panel_count == 1));

    let bxml = dir.join("cabinet.bxml");
    fs::write(
        &bxml,
        r#"<?xml version="1.0"?><Проект Наименование="Шкаф"><Панель Наименование="Полка" Длина="600" Ширина="400" Толщина="16" Материал="ЛДСП Дуб"/></Проект>"#,
    )
    .map_err(|e| e.to_string())?;
    assert_eq!(inspect_file(&bxml)?.format, "bazis-xml");

    let bcsv = dir.join("cutlist.csv");
    fs::write(
        &bcsv,
        "Деталь;Длина;Ширина;Кол-во;Толщина;Декор;Кромка\nПолка;600;400;2;16;Дуб;2L+2W\n",
    )
    .map_err(|e| e.to_string())?;
    let s_csv = inspect_file(&bcsv)?;
    assert_eq!(s_csv.format, "cutlist-csv");
    assert!(s_csv.furniture.as_ref().is_some_and(|f| f.panel_count == 2));

    let b3d = dir.join("secret.b3d");
    fs::write(&b3d, b"BAZIS_BINARY_PAYLOAD").map_err(|e| e.to_string())?;
    let b3d_err = inspect_file(&b3d).err().map_or_default(|e| e.to_string());
    assert!(b3d_err.contains("encrypted"));

    // 21. Symlink escape on OBJ companion rejected
    let outside = temp_dir("outside");
    let secret = outside.join("secret.mtl");
    fs::write(&secret, "newmtl Secret\n").map_err(|e| e.to_string())?;
    let link = dir.join("escape.mtl");
    symlink(&secret, &link).map_err(|e| e.to_string())?;
    let obj_esc = dir.join("esc.obj");
    fs::write(
        &obj_esc,
        "mtllib escape.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n",
    )
    .map_err(|e| e.to_string())?;
    let s_esc = inspect_file(&obj_esc)?;
    assert_eq!(s_esc.companions.len(), 0);
    assert_eq!(s_esc.verified_companions.len(), 0);

    // 22. SanitizeModelText strips control & bidi overrides + ToPublic strips nested control chars (Bug #7)
    let dirty = "Part\u{202E}evil\u{0007}\nName";
    let clean = sanitize_model_text(dirty, 120);
    assert!(!clean.contains('\u{202E}'));
    assert!(!clean.contains('\u{0007}'));
    assert!(!clean.contains('\n'));

    let pub_summary = s_bjs.to_public();
    assert_eq!(pub_summary.companions.len(), 0);
    assert_eq!(pub_summary.verified_companions.len(), 0);

    let _ = fs::remove_dir_all(&dir);
    let _ = fs::remove_dir_all(&outside);
    Ok(())
}

#[test]
fn gcode_non_ascii_tokens_and_blend5_invalid_utf8_do_not_panic()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("utf8_boundaries");
    let gc = dir.join("localized.gcode");
    fs::write(
        &gc,
        concat!(
            "; generated by PrusaSlicer\n",
            "; total estimated time = 2ч 30мин 1h 5m\n",
            "G90\n",
            "M82\n",
            "G92 ч0 ёмкость E0 X0 Y0\n",
            "G1X10Y10E1.5 ; комментарий\n",
            "G1X10Я20Y30E4.5 ; тест\n",
            "G1 X20 Y10 ч1 E3.0\n",
        ),
    )?;
    let s_gc = inspect_file(&gc)?;
    let print = s_gc.print.as_ref().ok_or("missing print metadata")?;
    assert_eq!(print.estimated_time_sec, 3_900);
    assert!(s_gc.bbox.is_some());

    let bad_blend = dir.join("bad_v5_header.blend");
    let mut raw = b"BLENDER17-01v".to_vec();
    raw.extend_from_slice(&[0xff, 0xff, 0xff, 0xff]);
    raw.extend_from_slice(&[0u8; 32]);
    fs::write(&bad_blend, &raw)?;
    let _ = inspect_file(&bad_blend);

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn parser_overflow_amf_budget_and_non_utf8_regression() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("audit_regressions");

    // 1. ASCII PLY usize::MAX face vertex count must not overflow or panic
    let ply_oob = dir.join("overflow.ply");
    fs::write(
        &ply_oob,
        concat!(
            "ply\n",
            "format ascii 1.0\n",
            "element vertex 3\n",
            "property float x\n",
            "property float y\n",
            "property float z\n",
            "element face 1\n",
            "property list uchar int vertex_indices\n",
            "end_header\n",
            "0 0 0\n",
            "1 0 0\n",
            "0 1 0\n",
            "18446744073709551615 0 1 2\n",
        ),
    )?;
    let s_ply_oob = inspect_file(&ply_oob)?;
    assert_eq!(s_ply_oob.vertices, 3);
    assert_eq!(s_ply_oob.triangles, 0);

    // 2. OFF usize::MAX face vertex count must not overflow or panic
    let off_oob = dir.join("overflow.off");
    fs::write(
        &off_oob,
        concat!(
            "OFF\n",
            "3 1 0\n",
            "0 0 0\n",
            "1 0 0\n",
            "0 1 0\n",
            "18446744073709551615 0 1 2\n",
        ),
    )?;
    let s_off_oob = inspect_file(&off_oob)?;
    assert_eq!(s_off_oob.vertices, 3);
    assert_eq!(s_off_oob.triangles, 0);

    // 3. 3MF layer_ranges i32::MAX must saturate instead of panicking
    let mf_max = dir.join("max_layer.3mf");
    {
        let f = fs::File::create(&mf_max)?;
        let mut zw = ZipWriter::new(f);
        let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zw.start_file("3D/3dmodel.model", opt)?;
        zw.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources><object id="1" type="model"><mesh>
    <vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices>
    <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
  </mesh></object></resources>
  <build><item objectid="1"/></build>
</model>"#,
        )?;
        zw.start_file("Metadata/slice_info.config", opt)?;
        zw.write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<config><plate>
  <metadata key="index" value="1"/>
  <layer_filament_list layer_ranges="2147483647"/>
</plate></config>"#,
        )?;
        zw.finish()?;
    }
    let s_mf_max = inspect_file(&mf_max)?;
    assert_eq!(s_mf_max.triangles, 1);

    // 4. AMF ZIP archive entry-count DoS cap parity
    let amf_many = dir.join("too_many.amf");
    {
        let f = fs::File::create(&amf_many)?;
        let mut zw = ZipWriter::new(f);
        let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for i in 0..1025 {
            zw.start_file(format!("e{i}.txt"), opt)?;
            zw.write_all(b"x")?;
        }
        zw.finish()?;
    }
    let amf_err = inspect_file(&amf_many)
        .err()
        .map_or_default(|e| e.to_string());
    assert_eq!(amf_err, "AMF archive exceeds entry limit");

    // 5. Non-UTF-8 (CP1251) bytes in all 7 text parsers must parse cleanly
    let cp1251_word: &[u8] = &[0xca, 0xee, 0xf0, 0xef, 0xf3, 0xf1];

    // 5a. OBJ
    let obj_cp = dir.join("cp1251.obj");
    let mut obj_bytes = b"# ".to_vec();
    obj_bytes.extend_from_slice(cp1251_word);
    obj_bytes.extend_from_slice(b"\nv 0 0 0\nv 10 0 0\nv 0 10 0\nf 1 2 3\n");
    fs::write(&obj_cp, &obj_bytes)?;
    assert_eq!(inspect_file(&obj_cp)?.triangles, 1);

    // 5b. IGES (80-byte fixed-column records containing single-byte CP1251 characters)
    let igs_cp = dir.join("cp1251.igs");
    let mut igs_bytes = Vec::new();
    let mut push_igs = |sec: u8, seq: usize, payload: &[u8]| {
        let mut rec = [b' '; 80];
        let n = payload.len().min(72);
        rec[..n].copy_from_slice(&payload[..n]);
        rec[72] = sec;
        let num = format!("{seq:>7}");
        rec[73..80].copy_from_slice(num.as_bytes());
        igs_bytes.extend_from_slice(&rec);
        igs_bytes.push(b'\n');
    };
    push_igs(b'S', 1, cp1251_word);
    push_igs(b'G', 1, b"1H,,1H;,6Hmodel;");
    push_igs(b'D', 1, b"     110       1");
    push_igs(b'P', 1, b"110,0.,0.,0.,1.,0.,0.;");
    push_igs(b'T', 1, b"S      1G      1D      1P      1");
    fs::write(&igs_cp, &igs_bytes)?;
    assert_eq!(inspect_file(&igs_cp)?.format, "iges");

    // 5c. DXF
    let dxf_cp = dir.join("cp1251.dxf");
    let mut dxf_bytes = b"0\nSECTION\n2\nENTITIES\n0\nLINE\n8\n".to_vec();
    dxf_bytes.extend_from_slice(cp1251_word);
    dxf_bytes.extend_from_slice(b"\n10\n0\n20\n0\n11\n10\n21\n20\n0\nENDSEC\n0\nEOF\n");
    fs::write(&dxf_cp, &dxf_bytes)?;
    let s_dxf_cp = inspect_file(&dxf_cp)?;
    assert_eq!(s_dxf_cp.parts.len(), 1);

    // 5d. PLY
    let ply_cp = dir.join("cp1251.ply");
    let mut ply_bytes = b"ply\nformat ascii 1.0\ncomment ".to_vec();
    ply_bytes.extend_from_slice(cp1251_word);
    ply_bytes.extend_from_slice(
        b"\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n10 0 0\n0 10 0\n3 0 1 2\n",
    );
    fs::write(&ply_cp, &ply_bytes)?;
    assert_eq!(inspect_file(&ply_cp)?.triangles, 1);

    // 5e. OFF (CP1251 comment must not truncate mesh)
    let off_cp = dir.join("cp1251.off");
    let mut off_bytes = b"OFF\n# ".to_vec();
    off_bytes.extend_from_slice(cp1251_word);
    off_bytes.extend_from_slice(b"\n3 1 0\n0 0 0\n10 0 0\n0 10 0\n3 0 1 2\n");
    fs::write(&off_cp, &off_bytes)?;
    assert_eq!(inspect_file(&off_cp)?.triangles, 1);

    // 5f. PTS
    let pts_cp = dir.join("cp1251.pts");
    let mut pts_bytes = b"# ".to_vec();
    pts_bytes.extend_from_slice(cp1251_word);
    pts_bytes.extend_from_slice(b"\n0 0 0\n10 0 0\n0 10 5\n");
    fs::write(&pts_cp, &pts_bytes)?;
    assert_eq!(inspect_file(&pts_cp)?.vertices, 3);

    // 5g. BVH
    let bvh_cp = dir.join("cp1251.bvh");
    let mut bvh_bytes = b"HIERARCHY\nROOT ".to_vec();
    bvh_bytes.extend_from_slice(cp1251_word);
    bvh_bytes.extend_from_slice(b"\n{\n  OFFSET 0 0 0\n}\nMOTION\nFrames: 1\n");
    fs::write(&bvh_cp, &bvh_bytes)?;
    assert_eq!(inspect_file(&bvh_cp)?.format, "bvh");

    // 6. Non-finite float rejection (Bazis NaN/Inf + extreme PTS bbox overflow)
    let bazis_nan = dir.join("nan.bscript");
    fs::write(&bazis_nan, "AddVertPanel(0, 0, Math.sqrt(-1), 500, 0);\n")?;
    let err_nan = inspect_file(&bazis_nan)
        .err()
        .map_or_default(|e| e.to_string());
    assert!(
        err_nan.contains("non-finite"),
        "unexpected error: {err_nan}"
    );

    let bazis_inf = dir.join("inf.bscript");
    fs::write(
        &bazis_inf,
        "var p = AddVertPanel(0, 0, 500, 500, 0);\np.Translate(0, 1e308 * 10, 0);\n",
    )?;
    let err_inf = inspect_file(&bazis_inf)
        .err()
        .map_or_default(|e| e.to_string());
    assert!(
        err_inf.contains("non-finite"),
        "unexpected error: {err_inf}"
    );

    let pts_inf = dir.join("extreme.pts");
    fs::write(&pts_inf, "-1e308 0 0\n1e308 0 0\n")?;
    let err_pts = inspect_file(&pts_inf)
        .err()
        .map_or_default(|e| e.to_string());
    assert!(
        err_pts.contains("non-finite"),
        "unexpected error: {err_pts}"
    );

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn per_line_budget_enforced_across_text_formats() -> Result<(), Box<dyn std::error::Error>> {
    let dir = temp_dir("line-budgets");
    let ok_64k = vec![b'A'; 64 << 10];
    let over_1m = vec![b'A'; (1 << 20) + 64];
    let over_2m = vec![b'A'; (2 << 20) + 64];
    let over_4m = vec![b'A'; (4 << 20) + 64];

    let write_pair = |name: &str,
                      prefix: &[u8],
                      pad: &[u8],
                      suffix: &[u8]|
     -> Result<PathBuf, Box<dyn std::error::Error>> {
        let fp = dir.join(name);
        let mut f = fs::File::create(&fp)?;
        f.write_all(prefix)?;
        f.write_all(pad)?;
        f.write_all(suffix)?;
        Ok(fp)
    };

    // 1 MiB line budgets: PCD, PTS, BVH (valid under limit -> Ok; over 1 MiB -> Err("could not read file"))
    let pcd_prefix = b"# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nSIZE 4 4 4\nTYPE F F F\nCOUNT 1 1 1\nWIDTH 3\nHEIGHT 1\nPOINTS 3\n# ";
    let pcd_suffix = b"\nDATA ascii\n0 0 0\n1 0 0\n0 1 0\n";
    assert!(inspect_file(&write_pair("ok.pcd", pcd_prefix, &ok_64k, pcd_suffix)?).is_ok());
    let pcd_err = inspect_file(&write_pair("long.pcd", pcd_prefix, &over_1m, pcd_suffix)?)
        .err()
        .ok_or("long.pcd must fail")?
        .to_string();
    assert_eq!(pcd_err, "could not read file");

    let pts_suffix = b"\n0 0 0\n1 0 0\n0 1 0\n";
    assert!(inspect_file(&write_pair("ok.pts", b"# ", &ok_64k, pts_suffix)?).is_ok());
    let pts_err = inspect_file(&write_pair("long.pts", b"# ", &over_1m, pts_suffix)?)
        .err()
        .ok_or("long.pts must fail")?
        .to_string();
    assert_eq!(pts_err, "could not read file");

    let bvh_prefix = b"HIERARCHY\nROOT Hips_";
    let bvh_suffix = b"\n{\n  OFFSET 0 0 0\n  CHANNELS 6 Xposition Yposition Zposition Zrotation Xrotation Yrotation\n  End Site\n  {\n    OFFSET 0 1 0\n  }\n}\nMOTION\nFrames: 1\nFrame Time: 0.033\n0 0 0 0 0 0\n";
    assert!(inspect_file(&write_pair("ok.bvh", bvh_prefix, &ok_64k, bvh_suffix)?).is_ok());
    let bvh_err = inspect_file(&write_pair("long.bvh", bvh_prefix, &over_1m, bvh_suffix)?)
        .err()
        .ok_or("long.bvh must fail")?
        .to_string();
    assert_eq!(bvh_err, "could not read file");

    // IGES: valid 80-column file passes; >1 MiB line fails cleanly at the line cap
    let iges_valid = concat!(
        "                                                                        S      1\n",
        "1H,,1H;,,,,,,                                                           G      1\n",
        "     110       1       0       0       0       0       0       000000000D      1\n",
        "110,0.,0.,0.,1.,0.,0.;                                                 1P      1\n",
        "S      1G      1D      1P      1                                        T      1\n",
    );
    let ok_iges = dir.join("ok.iges");
    fs::write(&ok_iges, iges_valid)?;
    assert!(inspect_file(&ok_iges).is_ok());
    let iges_err = inspect_file(&write_pair("long.iges", b"", &over_1m, b"\n")?)
        .err()
        .ok_or("long.iges must fail")?
        .to_string();
    assert!(
        iges_err.contains("invalid IGES record length"),
        "unexpected IGES error: {iges_err}"
    );

    // MTL (1 MiB raw-byte budget): 600 KiB legacy non-UTF-8 bytes (1.8 MiB if lossy-inflated) stays under 1 MiB;
    // >1 MiB raw line stops scanning MTL cleanly before the second material.
    let legacy_600k = vec![0xC0u8; 600 << 10];
    let mtl_ok_dir = dir.join("mtl_ok");
    fs::create_dir_all(&mtl_ok_dir)?;
    let mut f = fs::File::create(mtl_ok_dir.join("m.mtl"))?;
    f.write_all(b"newmtl before\nKd 1 0 0\n# ")?;
    f.write_all(&legacy_600k)?;
    f.write_all(b"\nnewmtl after\nKd 0 1 0\n")?;
    let obj_ok = mtl_ok_dir.join("box.obj");
    fs::write(
        &obj_ok,
        "mtllib m.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n",
    )?;
    let mtl_ok_summary = inspect_file(&obj_ok)?;
    assert_eq!(
        mtl_ok_summary.materials.len(),
        2,
        "600 KiB legacy non-UTF-8 MTL line must not trip 1 MiB raw budget"
    );

    let mtl_over_dir = dir.join("mtl_over");
    fs::create_dir_all(&mtl_over_dir)?;
    let mut f = fs::File::create(mtl_over_dir.join("m.mtl"))?;
    f.write_all(b"newmtl before\nKd 1 0 0\n# ")?;
    f.write_all(&over_1m)?;
    f.write_all(b"\nnewmtl after\nKd 0 1 0\n")?;
    let obj_over = mtl_over_dir.join("box.obj");
    fs::write(
        &obj_over,
        "mtllib m.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n",
    )?;
    let mtl_over_summary = inspect_file(&obj_over)?;
    assert_eq!(
        mtl_over_summary.materials.len(),
        1,
        ">1 MiB MTL line must stop scanning before second material"
    );

    // 2 MiB line budget: DXF
    let dxf_prefix = b"999\n";
    let dxf_suffix = b"\n0\nSECTION\n2\nENTITIES\n0\n3DFACE\n10\n0\n20\n0\n30\n0\n11\n1\n21\n0\n31\n0\n12\n0\n22\n1\n32\n0\n13\n0\n23\n1\n33\n0\n0\nENDSEC\n0\nEOF\n";
    assert!(inspect_file(&write_pair("ok.dxf", dxf_prefix, &ok_64k, dxf_suffix)?).is_ok());
    let dxf_err = inspect_file(&write_pair("long.dxf", dxf_prefix, &over_2m, dxf_suffix)?)
        .err()
        .ok_or("long.dxf must fail")?
        .to_string();
    assert_eq!(dxf_err, "could not read file");

    // 4 MiB line budgets: G-code, OBJ, PLY, OFF, ASCII STL
    let gcode_suffix = b"\nG90\nM82\nG1 X0 Y0 Z0.2 E0\nG1 X10 Y0 E1\nG1 X10 Y10 E2\n";
    assert!(inspect_file(&write_pair("ok.gcode", b"; ", &ok_64k, gcode_suffix)?).is_ok());
    let gcode_err = inspect_file(&write_pair("long.gcode", b"; ", &over_4m, gcode_suffix)?)
        .err()
        .ok_or("long.gcode must fail")?
        .to_string();
    assert_eq!(gcode_err, "could not read file");

    let obj_suffix = b"\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n";
    assert!(inspect_file(&write_pair("ok.obj", b"# ", &ok_64k, obj_suffix)?).is_ok());
    let obj_err = inspect_file(&write_pair("long.obj", b"# ", &over_4m, obj_suffix)?)
        .err()
        .ok_or("long.obj must fail")?
        .to_string();
    assert_eq!(obj_err, "could not read file");

    let ply_prefix = b"ply\nformat ascii 1.0\ncomment ";
    let ply_suffix = b"\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n";
    assert!(inspect_file(&write_pair("ok.ply", ply_prefix, &ok_64k, ply_suffix)?).is_ok());
    let ply_err = inspect_file(&write_pair("long.ply", ply_prefix, &over_4m, ply_suffix)?)
        .err()
        .ok_or("long.ply must fail")?
        .to_string();
    assert_eq!(ply_err, "unterminated PLY header");

    let off_prefix = b"OFF\n# ";
    let off_suffix = b"\n3 1 0\n0 0 0\n1 0 0\n0 1 0\n3 0 1 2\n";
    assert!(inspect_file(&write_pair("ok.off", off_prefix, &ok_64k, off_suffix)?).is_ok());
    let off_err = inspect_file(&write_pair("long.off", off_prefix, &over_4m, off_suffix)?)
        .err()
        .ok_or("long.off must fail")?
        .to_string();
    assert_eq!(off_err, "could not read file");

    let stl_prefix = b"solid test_";
    let stl_suffix = b"\nfacet normal 0 0 1\n outer loop\n  vertex 0 0 0\n  vertex 1 0 0\n  vertex 0 1 0\n endloop\nendfacet\nendsolid test\n";
    assert!(inspect_file(&write_pair("ok.stl", stl_prefix, &ok_64k, stl_suffix)?).is_ok());
    let stl_err = inspect_file(&write_pair("long.stl", stl_prefix, &over_4m, stl_suffix)?)
        .err()
        .ok_or("long.stl must fail")?
        .to_string();
    assert_eq!(stl_err, "could not read file");

    // 4 MiB line budget: BGCode (raw G-code, MeatPack Modified, and FileMetadata blocks with 2 MiB non-UTF-8 raw lines)
    let build_bgcode = |blocks: &[(u16, u16, &[u8])]| -> Vec<u8> {
        let total: usize = 10 + blocks.iter().map(|(_, _, p)| 10 + p.len()).sum::<usize>();
        let mut out = Vec::with_capacity(total);
        out.extend_from_slice(b"GCDE");
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        for &(b_type, encoding, payload) in blocks {
            out.extend_from_slice(&b_type.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&encoding.to_le_bytes());
            out.extend_from_slice(payload);
        }
        out
    };
    let bgcode_moves = b"\nG90\nM82\nG1X0Y0Z0.2E0\nG1X10Y0E1\nG1X10Y10E2\n";
    let legacy_2m = vec![0xC0u8; 2 << 20];

    let mut raw_ok_payload = b"; ".to_vec();
    raw_ok_payload.extend_from_slice(&legacy_2m);
    raw_ok_payload.extend_from_slice(gcode_suffix);
    let bg_raw_ok = dir.join("ok_raw.bgcode");
    fs::write(&bg_raw_ok, build_bgcode(&[(1, 0, &raw_ok_payload)]))?;
    assert!(inspect_file(&bg_raw_ok).is_ok());

    let mut raw_over_payload = b"; ".to_vec();
    raw_over_payload.extend_from_slice(&over_4m);
    raw_over_payload.extend_from_slice(gcode_suffix);
    let bg_raw_over = dir.join("long_raw.bgcode");
    fs::write(&bg_raw_over, build_bgcode(&[(1, 0, &raw_over_payload)]))?;
    let bg_raw_err = inspect_file(&bg_raw_over)
        .err()
        .ok_or("long_raw.bgcode must fail")?
        .to_string();
    assert_eq!(bg_raw_err, "could not read file");

    let mut mp_ok_payload = b"; ".to_vec();
    mp_ok_payload.extend_from_slice(&legacy_2m);
    mp_ok_payload.extend_from_slice(bgcode_moves);
    let bg_mp_ok = dir.join("ok_meatpack.bgcode");
    fs::write(&bg_mp_ok, build_bgcode(&[(1, 2, &mp_ok_payload)]))?;
    assert!(
        inspect_file(&bg_mp_ok).is_ok(),
        "2 MiB legacy non-UTF-8 MeatPack line (6 MiB if lossy-inflated) must not trip 4 MiB raw budget"
    );

    let mut mp_over_payload = b"; ".to_vec();
    mp_over_payload.extend_from_slice(&over_4m);
    mp_over_payload.extend_from_slice(bgcode_moves);
    let bg_mp_over = dir.join("long_meatpack.bgcode");
    fs::write(&bg_mp_over, build_bgcode(&[(1, 2, &mp_over_payload)]))?;
    let bg_mp_err = inspect_file(&bg_mp_over)
        .err()
        .ok_or("long_meatpack.bgcode must fail")?
        .to_string();
    assert_eq!(bg_mp_err, "Binary G-code exceeds decoded size budget");

    let mut meta_ok_payload = b"note=".to_vec();
    meta_ok_payload.extend_from_slice(&legacy_2m);
    meta_ok_payload.push(b'\n');
    let bg_meta_ok = dir.join("ok_meta.bgcode");
    fs::write(
        &bg_meta_ok,
        build_bgcode(&[(0, 0, &meta_ok_payload), (1, 0, gcode_suffix)]),
    )?;
    assert!(
        inspect_file(&bg_meta_ok).is_ok(),
        "2 MiB legacy non-UTF-8 BGCode metadata line must not trip 4 MiB raw budget"
    );

    let mut meta_over_payload = b"note=".to_vec();
    meta_over_payload.extend_from_slice(&over_4m);
    meta_over_payload.push(b'\n');
    let bg_meta_over = dir.join("long_meta.bgcode");
    fs::write(
        &bg_meta_over,
        build_bgcode(&[(0, 0, &meta_over_payload), (1, 0, gcode_suffix)]),
    )?;
    let bg_meta_err = inspect_file(&bg_meta_over)
        .err()
        .ok_or("long_meta.bgcode must fail")?
        .to_string();
    assert_eq!(bg_meta_err, "Binary G-code exceeds decoded size budget");

    let _ = fs::remove_dir_all(&dir);
    Ok(())
}
