# Caliper

Native local 3D, Blender, USD, CAD, 3D-printing, scan, voxel, and Bazis-Mebelshchik furniture viewer plugin for OpenAI Codex.

## Install from OpenAI Codex Plugin Marketplace

```bash
codex plugin marketplace add SergeiNikolenko/Caliper --ref main
codex plugin add caliper@caliper
```

In Codex Desktop, choose **Add plugin marketplace** with source `SergeiNikolenko/Caliper` and ref `main`, then install `caliper`.

## Features

- **Blender, USD & DCC scenes:** `.blend` (Blender 2.8–5.x via pure-Rust native SDNA parser (`#![forbid(unsafe_code)]`) by default supporting uncompressed, gzip, and zstd `.blend`; optional headless Blender CLI opt-in via `CALIPER_ALLOW_BLENDER_CLI=1` for trusted local `.blend` modifiers, binary `.usdc`/`.usdz`, and `.abc`—on macOS, single-file staged in a private temp directory under a fail-closed default-deny Seatbelt `sandbox-exec` profile; on Linux, script-disabled without an OS filesystem sandbox), ASCII `.usda` / `.usdz` (with `metersPerUnit`, `upAxis`, `xformOpOrder`, and n-gon triangulation), `.glb` / `.gltf` / `.vrm` (glTF 2.0 with offline Draco & Meshopt decoding, animations & clay override), `.fbx`, `.dae`, `.kmz`, `.wrl`, `.x3d`, `.3ds`, `.lwo`, and `.bvh` (motion capture skeletons).
- **3D printing, mesh, voxel & scan formats:** `.3mf` (Bambu Studio / OrcaSlicer / PrusaSlicer multi-plate instances, part trees, bed substrate & temperatures, filament usage/cost, and embedded `Metadata/plate_N.gcode` layer preview), `.amf` (XML & ZIP), `.gcode` / `.gco` / `.g` & `.bgcode` (Prusa/Orca Binary G-code with CRC32 verification, Deflate/Heatshrink/MeatPack decoding, and interactive layer preview), `.stl`, `.obj` (+ `.mtl` & local textures), `.off` (OFF/COFF), `.ply`, `.vtk`, `.vox` (MagicaVoxel), and `.pcd` / `.pts` (3D point clouds).
- **CAD & Bazis-Mebelshchik formats:** `.step` / `.stp` / `.iges` / `.igs` / `.brep` / `.brp` (offline OpenCASCADE WASM tessellation under strict CSP), `.3dm` (Rhinoceros 3D via lazy offline `rhino3dm` WASM), `.dxf`, and Bazis-Mebelshchik furniture models (`.js` / `.bscript` deterministic script evaluator with automatic sibling `.csv` cutlist enrichment, `.xml` / `.bxml`, and `.csv` cutlists) with procedural woodgrain/melamine decors, block hierarchy, sheet area & 2800×2070 sheet estimates, 3D edge-banding highlights, and CSV BOM export.
- **Codex MCP Apps integration:** file viewer entrypoint, side-pane `caliper.open_viewer` tool, thread tab (`3D Workspace`), sidebar app (`Caliper`), bidirectional `observe_viewer` / `control_viewer` (including explicit PNG scene capture), and private chunked binary/WASM streaming outside LLM context.
- **Engineering & print inspection:** Turntable Z-up / Trackball controls with zoom-to-cursor, interactive ViewCube, Solid / CAD Edges / Wireframe / X-Ray / Normals shading, 45° / 55° overhang heatmap, verified watertight/manifold checks with open-edge highlighting, 3-axis clipping planes with per-plane stencil solid cap fill, vertex-snapping Distance / Angle / Diameter measurements, Explode view, Overlay & Split comparison, textured printer build plates (Auto, Bambu A1 mini / 256 / H2D, Prusa MK4/Core One, Voron 300; Textured PEI / Smooth PEI / Cool / Engineering) with live bed-fit checks, PNG / 360° WebM export, hot reload from disk, and macOS Reveal in Finder / Open With.
- **Codex UI Atlas styling:** light and dark themes matching Codex Desktop `build-26.1218` surface, text, border, shadow, typography (`13px` / `400` tab chrome, tabular numbers), and monochrome icon tokens.

## Supported Platforms & Prerequisites

- **Supported platforms:** macOS (`darwin/arm64`, `darwin/amd64`) and Linux (`linux/amd64`, `linux/arm64`). macOS Finder Reveal / Open With gracefully disables on Linux.
- **Build prerequisites:** Rust 1.88+ (Edition 2024 / Cargo), Bun 1.2+, and Node.js 20+.

## Clean Build & Local Install

```bash
bash scripts/build.sh
node scripts/install-local.mjs
```

The local QA HTTP harness is excluded from production builds. To run local browser QA with an ephemeral bearer token and strict CSP, build with `cargo build --release --locked --features dev-http -p caliper-mcp`.

## Tests

```bash
cargo clippy --workspace --all-targets -- -D warnings
cargo clippy --workspace --all-targets --features dev-http -- -D warnings
cargo test --workspace --locked --offline
cargo test --workspace --features dev-http --locked --offline
cd web && bun run typecheck && bun run test
```

## Third-Party Licenses

Caliper bundles `occt-import-js` (Open CASCADE Technology) under LGPL-2.1 as standalone dynamically loaded WASM assets. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md](THIRD_PARTY_NOTICES/occt-import-js-LGPL-2.1.md).
