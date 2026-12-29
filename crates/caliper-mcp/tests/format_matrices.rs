//! Two-tier MCP `open_viewer`/`open_file` tests and special 3D format matrices.

#![forbid(unsafe_code)]

use std::fs;
use std::io::{BufRead as _, BufReader, Write as _};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use caliper_mcp::{Request, Server};
use serde_json::{Value, json};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map_or_else(|| PathBuf::from("."), Path::to_path_buf)
}

fn make_temp_dir(label: &str) -> PathBuf {
    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "caliper-matrix-{label}-{}-{seq}",
        std::process::id()
    ));
    let _ = fs::create_dir_all(&dir);
    dir
}

fn call_tool(srv: &Server, id: i64, name: &str, args: &Value) -> Value {
    let req = Request {
        jsonrpc: "2.0".to_owned(),
        id: Some(json!(id)),
        method: "tools/call".to_owned(),
        params: json!({ "name": name, "arguments": args }),
    };
    srv.handle_request(&req, None).result.unwrap_or(Value::Null)
}

fn call_open_file(srv: &Server, id: i64, file_path: &Path) -> Value {
    let fname = file_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("model");
    let req = Request {
        jsonrpc: "2.0".to_owned(),
        id: Some(json!(id)),
        method: "tools/call".to_owned(),
        params: json!({
            "name": "caliper.open_file",
            "arguments": { "file": { "name": fname, "resourceUri": format!("file:///{fname}") } },
            "_meta": { "openai/resource": { "path": file_path } }
        }),
    };
    srv.handle_request(&req, None).result.unwrap_or(Value::Null)
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xedb8_8320 & mask);
        }
    }
    !crc
}

fn write_stored_zip(
    path: &Path,
    entries: &[(&str, &[u8])],
) -> Result<(), Box<dyn std::error::Error>> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    for &(name, body) in entries {
        let offset = out.len() as u32;
        let nb = name.as_bytes();
        let crc = crc32_ieee(body);
        let sz = body.len() as u32;
        out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc.to_le_bytes());
        out.extend_from_slice(&sz.to_le_bytes());
        out.extend_from_slice(&sz.to_le_bytes());
        out.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(nb);
        out.extend_from_slice(body);

        central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc.to_le_bytes());
        central.extend_from_slice(&sz.to_le_bytes());
        central.extend_from_slice(&sz.to_le_bytes());
        central.extend_from_slice(&(nb.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(nb);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);
    out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    fs::write(path, out)?;
    Ok(())
}

#[test]
fn two_tier_open_viewer_vs_open_file_and_b3d_diagnostic() -> Result<(), Box<dyn std::error::Error>>
{
    let tmp = make_temp_dir("two-tier");
    let assets = repo_root().join("plugin/assets");
    let srv = Server::new(
        assets.to_str().unwrap_or(""),
        Some(tmp.join("recent.json")),
        None,
    );

    let stl = repo_root().join("testdata/hollow-box.stl");
    let full = call_tool(&srv, 1, "caliper.open_viewer", &json!({ "file": stl }));
    assert_ne!(full.get("isError").and_then(Value::as_bool), Some(true));
    let full_tris = full["structuredContent"]["documents"][0]["summary"]["triangles"]
        .as_u64()
        .unwrap_or(0);
    assert!(full_tris > 0, "open_viewer must run full STL inspection");

    let fast = call_open_file(&srv, 2, &stl);
    assert_ne!(
        fast.get("isError").and_then(Value::as_bool),
        Some(true),
        "fast={fast}"
    );
    let fast_pub = &fast["structuredContent"]["documents"][0];
    let doc_id = fast_pub["id"].as_str().unwrap_or_default();
    assert_eq!(
        fast_pub["summary"]["triangles"].as_u64().unwrap_or(0),
        0,
        "open_file fast path skips heavy STL geometry inspection"
    );
    assert!(
        fast["structuredContent"].get("inlineBytes").is_none(),
        "inlineBytes must never leak into structuredContent"
    );
    assert!(
        fast["_meta"]["inlineBytes"][doc_id]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "small STL should be inlined in _meta.inlineBytes on open_file"
    );

    let blend = repo_root().join("testdata/sample-scene.blend");
    let fast_blend = call_open_file(&srv, 3, &blend);
    assert_ne!(
        fast_blend.get("isError").and_then(Value::as_bool),
        Some(true),
        "fast_blend={fast_blend}"
    );
    assert!(
        fast_blend["structuredContent"]["documents"][0]["summary"]["triangles"]
            .as_u64()
            .unwrap_or(0)
            > 0,
        ".blend must force conversion/inspection even on open_file"
    );

    let b3d = tmp.join("cabinet.b3d");
    fs::write(&b3d, b"BAZIS-BINARY-MOCK")?;
    let b3d_full = call_tool(&srv, 4, "caliper.open_viewer", &json!({ "file": b3d }));
    assert_eq!(
        b3d_full.get("isError").and_then(Value::as_bool),
        Some(true),
        ".b3d must fail diagnostically in open_viewer"
    );
    let b3d_fast = call_open_file(&srv, 5, &b3d);
    assert_ne!(
        b3d_fast.get("isError").and_then(Value::as_bool),
        Some(true),
        ".b3d fast-opens for UI diagnostic card in open_file"
    );
    assert_eq!(
        b3d_fast["structuredContent"]["documents"][0]["format"].as_str(),
        Some("bazis-binary")
    );

    let xyz = tmp.join("cloud.xyz");
    fs::write(&xyz, b"0 0 0\n1 1 1\n")?;
    let xyz_res = call_tool(&srv, 6, "caliper.open_viewer", &json!({ "file": xyz }));
    assert_eq!(xyz_res.get("isError").and_then(Value::as_bool), Some(true));

    let _ = fs::remove_dir_all(&tmp);
    Ok(())
}

#[test]
fn special_format_matrices_usd_companions_bgcode_and_multiplate_3mf()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = make_temp_dir("special-formats");
    let assets = repo_root().join("plugin/assets");
    let srv = Server::new(
        assets.to_str().unwrap_or(""),
        Some(tmp.join("recent.json")),
        None,
    );

    let usda = repo_root().join("testdata/sample-scene.usda");
    let usda_bytes = fs::read(&usda)?;
    let r_usda = call_tool(&srv, 10, "caliper.open_viewer", &json!({ "file": usda }));
    assert_ne!(
        r_usda.get("isError").and_then(Value::as_bool),
        Some(true),
        "usda={r_usda}"
    );

    let usdz_ascii = tmp.join("ascii-scene.usdz");
    write_stored_zip(&usdz_ascii, &[("scene.usda", &usda_bytes)])?;
    let r_usdz_ascii = call_tool(
        &srv,
        11,
        "caliper.open_viewer",
        &json!({ "file": usdz_ascii }),
    );
    assert_ne!(
        r_usdz_ascii.get("isError").and_then(Value::as_bool),
        Some(true),
        "usdz_ascii={r_usdz_ascii}"
    );

    let usdc_bin = tmp.join("crate.usdc");
    fs::write(&usdc_bin, b"PXR-USDC\x00\x08\x00\x00\x00\x00\x00\x00")?;
    let r_usdc = call_tool(
        &srv,
        12,
        "caliper.open_viewer",
        &json!({ "file": usdc_bin }),
    );
    assert_eq!(r_usdc.get("isError").and_then(Value::as_bool), Some(true));

    let usdz_bin = repo_root().join("testdata/sample-scene.usdz");
    let r_usdz_bin = call_tool(
        &srv,
        13,
        "caliper.open_viewer",
        &json!({ "file": usdz_bin }),
    );
    assert_eq!(
        r_usdz_bin.get("isError").and_then(Value::as_bool),
        Some(true)
    );

    fs::write(tmp.join("albedo.png"), b"\x89PNG\r\n\x1a\nMOCK")?;
    let outside_dir = make_temp_dir("outside-secret");
    let secret_tex = outside_dir.join("secret.png");
    fs::write(&secret_tex, b"SECRET")?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret_tex, tmp.join("escape.png"))?;

    fs::write(
        tmp.join("part.mtl"),
        "newmtl M1\nmap_Kd albedo.png\nmap_Bump escape.png\n",
    )?;
    let obj_p = tmp.join("part.obj");
    fs::write(
        &obj_p,
        "mtllib part.mtl\nv 0 0 0\nv 10 0 0\nv 0 10 0\nf 1 2 3\n",
    )?;
    let r_obj = call_tool(&srv, 14, "caliper.open_viewer", &json!({ "file": obj_p }));
    assert_ne!(r_obj.get("isError").and_then(Value::as_bool), Some(true));
    let obj_comps: Vec<&str> = r_obj["_meta"]["documents"][0]["companions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    assert!(obj_comps.contains(&"part.mtl") && obj_comps.contains(&"albedo.png"));
    assert!(
        !obj_comps.contains(&"escape.png"),
        "symlink companion must be rejected by O_NOFOLLOW"
    );

    let dae_p = tmp.join("mesh.dae");
    fs::write(
        &dae_p,
        "<COLLADA><library_images><image><init_from>albedo.png</init_from></image></library_images><library_geometries><geometry id=\"g1\"/></library_geometries></COLLADA>",
    )?;
    let r_dae = call_tool(&srv, 15, "caliper.open_viewer", &json!({ "file": dae_p }));
    assert_ne!(r_dae.get("isError").and_then(Value::as_bool), Some(true));
    let dae_comps: Vec<&str> = r_dae["_meta"]["documents"][0]["companions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        dae_comps.contains(&"albedo.png"),
        "DAE companion must be verified and attached"
    );

    let wrl_p = tmp.join("scene.wrl");
    fs::write(
        &wrl_p,
        "#VRML V2.0 utf8\nShape { appearance Appearance { texture ImageTexture { url [\"albedo.png\"] } } geometry IndexedFaceSet { coord Coordinate { point [0 0 0, 10 0 0, 0 10 0] } coordIndex [0, 1, 2, -1] } }\n",
    )?;
    let r_wrl = call_tool(&srv, 16, "caliper.open_viewer", &json!({ "file": wrl_p }));
    assert_ne!(r_wrl.get("isError").and_then(Value::as_bool), Some(true));
    let wrl_comps: Vec<&str> = r_wrl["_meta"]["documents"][0]["companions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        wrl_comps.contains(&"albedo.png"),
        "WRL companion must be verified and attached"
    );

    let bazis_js = tmp.join("shelf.js");
    let bazis_csv = tmp.join("shelf.csv");
    fs::write(
        &bazis_csv,
        "Name,Length,Width,Thickness,Material,Edge\nSide,720,560,16,ЛДСП 16 Белый,0.4\n",
    )?;
    fs::write(
        &bazis_js,
        "let p = AddVertPanel(0, 0, 560, 720, 0); p.Name = \"Side\";\n",
    )?;
    let r_bazis = call_tool(
        &srv,
        17,
        "caliper.open_viewer",
        &json!({ "file": bazis_js }),
    );
    assert_ne!(r_bazis.get("isError").and_then(Value::as_bool), Some(true));
    let bazis_comps: Vec<&str> = r_bazis["_meta"]["documents"][0]["companions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        bazis_comps.contains(&"shelf.csv"),
        "Bazis JS must attach matching CSV companion"
    );

    let mp_3mf = tmp.join("multiplate.3mf");
    let model_xml = br#"<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="1" v3="3"/><triangle v1="1" v2="2" v3="3"/><triangle v1="2" v2="0" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>"#;
    let slice_xml = br##"<?xml version="1.0" encoding="UTF-8"?><config><plate><metadata key="index" value="1"/><metadata key="prediction" value="1200"/><metadata key="weight" value="12.5"/><filament id="1" type="PLA" color="#E57A1F" used_m="4.2" used_g="12.5"/></plate><plate><metadata key="index" value="2"/><metadata key="prediction" value="1800"/><metadata key="weight" value="18.0"/><filament id="1" type="PETG" color="#1A73E8" used_m="6.0" used_g="18.0"/></plate></config>"##;
    let plate1_gcode =
        b"; generated by BambuStudio\n; LAYER_CHANGE\nG90\nM83\nG1 X0 Y0 Z0.2\nG1 X10 Y0 E0.5\n";
    let plate2_gcode =
        b"; generated by BambuStudio\n; LAYER_CHANGE\nG90\nM83\nG1 X0 Y0 Z0.2\nG1 X15 Y0 E0.8\n";
    write_stored_zip(
        &mp_3mf,
        &[
            ("3D/3dmodel.model", model_xml),
            ("Metadata/slice_info.config", slice_xml),
            ("Metadata/plate_1.gcode", plate1_gcode),
            ("Metadata/plate_2.gcode", plate2_gcode),
        ],
    )?;
    let r_3mf = call_tool(&srv, 18, "caliper.open_viewer", &json!({ "file": mp_3mf }));
    assert_ne!(r_3mf.get("isError").and_then(Value::as_bool), Some(true));
    let print_meta = &r_3mf["structuredContent"]["documents"][0]["summary"]["threeMf"];
    assert_eq!(
        print_meta["hasGcode"].as_bool(),
        Some(true),
        "print_meta={print_meta}"
    );
    assert!(
        print_meta["plates"].as_array().map_or(0, Vec::len) >= 2,
        "multi-plate 3MF must report >= 2 plates"
    );

    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&outside_dir);
    Ok(())
}

#[test]
fn blender_cli_three_env_states_isolated_subprocess() -> Result<(), Box<dyn std::error::Error>> {
    let bin = env!("CARGO_BIN_EXE_caliper-mcp");
    let assets = repo_root().join("plugin/assets");
    let blend = repo_root().join("testdata/sample-scene.blend");
    let abc = repo_root().join("testdata/sample-scene.abc");
    let usdz = repo_root().join("testdata/sample-scene.usdz");

    let run_triple = |envs: &[(&str, &str)],
                      remove_envs: &[&str]|
     -> Result<(Value, Value, Value), Box<dyn std::error::Error>> {
        let mut cmd = Command::new(bin);
        cmd.arg("--stdio").arg("--assets-dir").arg(&assets);
        for k in remove_envs {
            cmd.env_remove(k);
        }
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let mut child = cmd
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()?;
        let mut stdin = child.stdin.take().ok_or("missing stdin")?;
        let stdout = child.stdout.take().ok_or("missing stdout")?;
        let mut reader = BufReader::new(stdout);
        for (id, file) in [(1i64, &blend), (2, &abc), (3, &usdz)] {
            let req = json!({"jsonrpc":"2.0","id":id,"method":"tools/call","params":{"name":"caliper.open_viewer","arguments":{"file":file}}});
            writeln!(stdin, "{req}")?;
        }
        stdin.flush()?;
        let mut r1 = Value::Null;
        let mut r2 = Value::Null;
        let mut r3 = Value::Null;
        let mut received = 0usize;
        let mut line = String::new();
        while received < 3 {
            line.clear();
            let n = reader.read_line(&mut line)?;
            if n == 0 {
                break;
            }
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                match v.get("id").and_then(Value::as_i64) {
                    Some(1) => {
                        r1 = v["result"].clone();
                        received += 1;
                    }
                    Some(2) => {
                        r2 = v["result"].clone();
                        received += 1;
                    }
                    Some(3) => {
                        r3 = v["result"].clone();
                        received += 1;
                    }
                    _ => {}
                }
            }
        }
        drop(stdin);
        let _ = child.wait()?;
        Ok((r1, r2, r3))
    };

    let (b1, a1, u1) = run_triple(
        &[],
        &[
            "CALIPER_ALLOW_BLENDER_CLI",
            "CALIPER_DISABLE_BLENDER_CLI",
            "CALIPER_BLENDER_BIN",
        ],
    )?;
    assert_ne!(
        b1.get("isError").and_then(Value::as_bool),
        Some(true),
        "default .blend={b1}"
    );
    assert_eq!(
        a1.get("isError").and_then(Value::as_bool),
        Some(true),
        "default .abc={a1}"
    );
    assert_eq!(
        u1.get("isError").and_then(Value::as_bool),
        Some(true),
        "default .usdz={u1}"
    );

    let (b2, a2, u2) = run_triple(
        &[("CALIPER_ALLOW_BLENDER_CLI", "1")],
        &["CALIPER_DISABLE_BLENDER_CLI"],
    )?;
    assert_ne!(
        b2.get("isError").and_then(Value::as_bool),
        Some(true),
        "allow .blend={b2}"
    );
    let has_blender = Path::new("/Applications/Blender.app/Contents/MacOS/Blender").exists();
    if has_blender {
        assert_ne!(
            a2.get("isError").and_then(Value::as_bool),
            Some(true),
            "allow+blender .abc={a2}"
        );
        assert_ne!(
            u2.get("isError").and_then(Value::as_bool),
            Some(true),
            "allow+blender .usdz={u2}"
        );
    } else {
        assert_eq!(a2.get("isError").and_then(Value::as_bool), Some(true));
        assert_eq!(u2.get("isError").and_then(Value::as_bool), Some(true));
    }

    let (b3, a3, u3) = run_triple(
        &[
            ("CALIPER_ALLOW_BLENDER_CLI", "1"),
            ("CALIPER_DISABLE_BLENDER_CLI", "1"),
        ],
        &[],
    )?;
    assert_ne!(
        b3.get("isError").and_then(Value::as_bool),
        Some(true),
        "disable .blend={b3}"
    );
    assert_eq!(
        a3.get("isError").and_then(Value::as_bool),
        Some(true),
        "disable .abc={a3}"
    );
    assert_eq!(
        u3.get("isError").and_then(Value::as_bool),
        Some(true),
        "disable .usdz={u3}"
    );
    Ok(())
}
