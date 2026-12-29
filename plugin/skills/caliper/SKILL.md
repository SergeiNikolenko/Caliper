---
name: caliper
description: Open and inspect local 3D, Blender, USD, CAD, 3D-printing, scan, voxel, and Bazis-Mebelshchik furniture models (BLEND, STL, 3MF, AMF, G-code/BGCode, OBJ/MTL, GLB/GLTF/VRM with Draco/Meshopt, USDZ/USD, ABC, PLY, STEP/IGES/BREP, Rhino 3DM, DXF, DAE/KMZ, WRL/X3D, FBX, 3DS, LWO, OFF, VTK, VOX, PCD/PTS, BVH, Bazis .js/.bscript/.xml/.bxml/.csv) inside Codex with build plates, layer toolpaths, materials, edge banding, measurements, clipping planes, and PNG capture.
---

# Caliper 3D Viewer

In Codex Desktop, prefer opening local 3D files in native Codex system tabs via `open_in_codex` (`target: { type: "file", path }`) — one file per system tab, using Caliper's file viewer entrypoint without duplicate tab bars. Use `caliper.open_viewer` when you need programmatic inspection (`caliper.observe_viewer`), viewer control or `capture_scene` (`caliper.control_viewer`), bundled examples, or two-model visual comparison.

## Supported Formats

- **Blender, USD & DCC Scenes**: `.blend` (Blender 2.8–5.x via pure-Rust native SDNA parser by default supporting uncompressed, gzip, and zstd files; optional headless Blender CLI via `CALIPER_ALLOW_BLENDER_CLI=1` for trusted local `.blend` modifiers, binary `.usdc`/`.usdz`, and `.abc`), ASCII `.usda`/`.usdz`, `.glb`/`.gltf`/`.vrm` (with offline Draco & Meshopt decompression), `.fbx`, `.dae`, `.kmz`, `.wrl`, `.x3d`, `.3ds`, `.lwo`, `.bvh` (motion capture skeletons).
- **3D Printing & Meshes**: `.3mf` (multi-plate Bambu/Orca/Prusa metadata, bed substrate, temps, filaments, plastic weight/length/cost, and embedded `Metadata/plate_N.gcode` layer preview), `.amf` (XML & ZIP), `.gcode`/`.gco`/`.g` & `.bgcode` (Prusa/Orca Binary G-code with CRC32 verification, Deflate/Heatshrink/MeatPack decoding, and interactive layer scrubber), `.stl`, `.obj` (+ `.mtl` & textures), `.off` (OFF/COFF), `.ply`, `.vtk`, `.vox` (MagicaVoxel), `.pcd`/`.pts` (point clouds).
- **CAD & Engineering**: `.step`/`.stp`, `.iges`/`.igs`, `.brep`/`.brp` (OpenCASCADE WASM under strict CSP), `.3dm` (Rhinoceros 3D via lazy offline `rhino3dm` WASM), `.dxf` (layers & units).
- **Bazis-Mebelshchik & Furniture**: `.js`/`.bscript` (deterministic Bazis script evaluator with automatic sibling `.csv` cutlist enrichment), `.xml`/`.bxml` (Bazis XML specs), `.csv` (furniture cutlists). Displays 3D panels with procedural woodgrain/melamine decors, block hierarchy, sheet area m², estimated 2800×2070 sheet count, edge-banding linear meters, edge-banding 3D highlight overlay, and CSV BOM export. Proprietary `.b3d`/`.fr3d`/`.f3d` archives report export guidance.

## Control Actions (`caliper.control_viewer`)

- Tabs & files: `open_files`, `replace_file`, `reload_file`, `activate_tab`, `close_tab`, `close_other_tabs`, `close_all_tabs`, `move_tab`, `set_display_mode`.
- Camera & display: `set_view_preset` (`iso`, `front`, `back`, `left`, `right`, `top`, `bottom`), `set_camera`, `reset_camera`, `fit_view`, `set_projection`, `set_shading`, `set_section`, `set_explode`, `set_part_visibility`, `select_part` (`partId`, optional `focus`), `set_plate`.
- Object selection & annotations: users can click any 3D part for live selection cards or toggle Codex `Annotate` (`⌘.`) to pick objects, surface points, or screen regions and attach numbered comments + annotated PNG views directly to the chat composer.
- Overlays & build plates (`set_overlays`): `grid`, `axes`, `bbox`, `overhangs`, `overhangAngleDeg` (`45`|`55`), `openEdges`, `edgeBanding`, `buildPlate` (`auto`|`off`|`a1mini`|`bambu256`|`h2d`|`prusa`|`voron300`), `buildPlateSurface` (`auto`|`textured_pei`|`smooth_pei`|`cool_plate`|`engineering`).
- Sliced G-code layers: `set_view_mode` (`model`|`layers`), `set_layer` (`layer`), `set_gcode_options` (`singleLayerOnly`, `showTravel`, `colorMode`: `feature`|`filament`).
- Visual inspection: `capture_scene` returns a PNG screenshot directly to the conversation.
