package formats

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"hash/crc32"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestBlenderCLIAndNativeSDNAOnRealBlender5File(t *testing.T) {
	blendPath := filepath.Join("..", "..", "testdata", "sample-scene.blend")
	if _, err := os.Stat(blendPath); err != nil {
		t.Fatalf("missing test fixture: %v", err)
	}

	// 1. Default behavior: pure-Go native SDNA parser (Blender CLI off by default)
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "")
	sumNative, err := InspectFile(blendPath)
	if err != nil {
		t.Fatalf("native SDNA InspectFile failed: %v", err)
	}
	if sumNative.Format != "blend" || sumNative.StreamFormat != "glb" || len(sumNative.StreamBytes) < 100 {
		t.Fatalf("unexpected native blend summary: format=%s stream=%s bytes=%d", sumNative.Format, sumNative.StreamFormat, len(sumNative.StreamBytes))
	}
	if sumNative.Triangles < 12 || len(sumNative.Parts) < 2 {
		t.Fatalf("expected >=2 parts and >=12 tris from Blender 5.2 native SDNA, got parts=%d tris=%d", len(sumNative.Parts), sumNative.Triangles)
	}
	if sumNative.DimensionsMm == nil || sumNative.DimensionsMm[0] < 3690 || sumNative.DimensionsMm[0] > 3710 || sumNative.DimensionsMm[1] < 1990 || sumNative.DimensionsMm[2] < 1990 {
		t.Fatalf("expected ~3700x2000x2000mm from Blender 5.2 native SDNA, got %+v", sumNative.DimensionsMm)
	}
	if sumNative.CAD == nil || !strings.Contains(sumNative.CAD.Schema, "Native SDNA") {
		t.Fatalf("expected Native SDNA schema, got %+v", sumNative.CAD)
	}

	// 2. Explicit opt-in Blender CLI path (when installed on host)
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "1")
	t.Setenv("CALIPER_DISABLE_BLENDER_CLI", "")
	if findBlenderCLI() != "" {
		sumCLI, err := InspectFile(blendPath)
		if err != nil {
			t.Fatalf("Blender CLI InspectFile failed: %v", err)
		}
		if sumCLI.StreamFormat != "glb" || len(sumCLI.StreamBytes) < 100 || sumCLI.Triangles < 12 || len(sumCLI.Parts) < 2 {
			t.Fatalf("unexpected CLI blend result: tris=%d parts=%d streamBytes=%d", sumCLI.Triangles, len(sumCLI.Parts), len(sumCLI.StreamBytes))
		}
		if sumCLI.CAD == nil || !strings.Contains(sumCLI.CAD.Schema, "CLI") {
			t.Fatalf("expected Blender CLI schema, got %+v", sumCLI.CAD)
		}
	}
}

func TestUSDAndAlembicAndRhinoAndDracoFixtures(t *testing.T) {
	td := filepath.Join("..", "..", "testdata")
	// ASCII USDA always works without Blender
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "")
	sUSDA, err := InspectFile(filepath.Join(td, "sample-scene.usda"))
	if err != nil {
		t.Fatalf("USDA inspect failed: %v", err)
	}
	if sUSDA.Format != "usda" || sUSDA.CAD == nil || !strings.Contains(sUSDA.CAD.Schema, "USDA") {
		t.Fatalf("unexpected USDA summary: %+v", sUSDA)
	}

	// Binary USDZ and Alembic fail closed cleanly by default until CALIPER_ALLOW_BLENDER_CLI=1
	if _, err := InspectFile(filepath.Join(td, "sample-scene.usdz")); err == nil || !strings.Contains(err.Error(), "CALIPER_ALLOW_BLENDER_CLI=1") {
		t.Fatalf("expected opt-in Blender CLI notice for binary USDZ, got %v", err)
	}
	if _, err := InspectFile(filepath.Join(td, "sample-scene.abc")); err == nil || !strings.Contains(err.Error(), "CALIPER_ALLOW_BLENDER_CLI=1") {
		t.Fatalf("expected opt-in Blender CLI notice for Alembic, got %v", err)
	}

	// Opt-in Blender CLI for USDZ Crate + Alembic
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "1")
	t.Setenv("CALIPER_DISABLE_BLENDER_CLI", "")
	if findBlenderCLI() != "" {
		sUSDZ, err := InspectFile(filepath.Join(td, "sample-scene.usdz"))
		if err != nil || sUSDZ.StreamFormat != "glb" || sUSDZ.Triangles < 12 {
			t.Fatalf("USDZ CLI inspect failed: err=%v sum=%+v", err, sUSDZ)
		}
		sABC, err := InspectFile(filepath.Join(td, "sample-scene.abc"))
		if err != nil || sABC.StreamFormat != "glb" || sABC.Triangles < 12 {
			t.Fatalf("Alembic CLI inspect failed: err=%v sum=%+v", err, sABC)
		}
	}

	// Draco GLB + Rhino 3DM
	sDraco, err := InspectFile(filepath.Join(td, "sample-draco.glb"))
	if err != nil || sDraco.Triangles < 12 {
		t.Fatalf("Draco GLB inspect failed: err=%v sum=%+v", err, sDraco)
	}
	s3DM, err := InspectFile(filepath.Join(td, "sample-cube.3dm"))
	if err != nil || s3DM.Format != "3dm" || s3DM.CAD == nil || !strings.Contains(s3DM.CAD.Schema, "Rhino 3DM") {
		t.Fatalf("Rhino 3DM inspect failed: err=%v sum=%+v", err, s3DM)
	}
}

func TestAllAdditional3DFormats(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, data []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, data, 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}

	// 1. OFF cube
	offPath := write("cube.off", []byte(`COFF
8 6 0
0 0 0 255 0 0
10 0 0 0 255 0
10 10 0 0 0 255
0 10 0 255 255 0
0 0 10 255 0 255
10 0 10 0 255 255
10 10 10 255 255 255
0 10 10 128 128 128
4 0 3 2 1
4 4 5 6 7
4 0 1 5 4
4 2 3 7 6
4 0 4 7 3
4 1 2 6 5
`))
	sOFF, err := InspectFile(offPath)
	if err != nil || sOFF.Triangles != 12 || !sOFF.HasVertexColors || sOFF.Manifold == nil || !*sOFF.Manifold.Watertight {
		t.Fatalf("OFF inspect unexpected: err=%v sum=%+v", err, sOFF)
	}

	// 2. AMF tetrahedron (raw XML)
	amfPath := write("tetra.amf", []byte(`<?xml version="1.0"?><amf unit="millimeter"><object id="0"><mesh><vertices><vertex><coordinates><x>0</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>10</x><y>0</y><z>0</z></coordinates></vertex><vertex><coordinates><x>0</x><y>10</y><z>0</z></coordinates></vertex><vertex><coordinates><x>0</x><y>0</y><z>10</z></coordinates></vertex></vertices><volume><triangle><v1>0</v1><v2>2</v2><v3>1</v3></triangle><triangle><v1>0</v1><v2>1</v2><v3>3</v3></triangle><triangle><v1>1</v1><v2>2</v2><v3>3</v3></triangle><triangle><v1>2</v1><v2>0</v2><v3>3</v3></triangle></volume></mesh></object></amf>`))
	sAMF, err := InspectFile(amfPath)
	if err != nil || sAMF.Triangles != 4 || len(sAMF.Parts) != 1 || sAMF.Parts[0].ID != "amf-0" {
		t.Fatalf("AMF inspect unexpected: err=%v sum=%+v", err, sAMF)
	}

	// 3. Binary G-code (.bgcode) with Deflate block + metadata block
	var bg bytes.Buffer
	bg.WriteString("GCDE")
	_ = binary.Write(&bg, binary.LittleEndian, uint32(1))
	_ = binary.Write(&bg, binary.LittleEndian, uint16(0)) // no checksum
	metaPayload := []byte("printer_model=Prusa MK4\nlayer_height=0.2\n")
	_ = binary.Write(&bg, binary.LittleEndian, uint16(2)) // printer metadata
	_ = binary.Write(&bg, binary.LittleEndian, uint16(0)) // none
	_ = binary.Write(&bg, binary.LittleEndian, uint32(len(metaPayload)))
	_ = binary.Write(&bg, binary.LittleEndian, uint16(0)) // INI
	bg.Write(metaPayload)
	gcodeRaw := []byte(";LAYER_CHANGE\nG21\nG90\nM83\nG1 Z0.2 F1200\nG1 X0 Y0 F3000\nG1 X20 Y0 E1.2 F1200\nG1 X20 Y20 E1.2\n")
	var zbuf bytes.Buffer
	zw := zlib.NewWriter(&zbuf)
	_, _ = zw.Write(gcodeRaw)
	_ = zw.Close()
	_ = binary.Write(&bg, binary.LittleEndian, uint16(1)) // GCode block
	_ = binary.Write(&bg, binary.LittleEndian, uint16(1)) // Deflate
	_ = binary.Write(&bg, binary.LittleEndian, uint32(len(gcodeRaw)))
	_ = binary.Write(&bg, binary.LittleEndian, uint32(zbuf.Len()))
	_ = binary.Write(&bg, binary.LittleEndian, uint16(0)) // Raw ASCII
	bg.Write(zbuf.Bytes())
	bgPath := write("part.bgcode", bg.Bytes())
	sBG, err := InspectFile(bgPath)
	if err != nil || sBG.StreamFormat != "gcode" || len(sBG.StreamBytes) == 0 || sBG.Print == nil {
		t.Fatalf("BGCode inspect unexpected: err=%v sum=%+v", err, sBG)
	}

	// 4. BREP, X3D, KMZ, 3DS, LWO, VTK, VOX, PCD, PTS, BVH, VRM
	brepPath := write("part.brep", []byte("DBRep_DrawableShape\nCASCADE Topology V1, (c) Matra-Datavision\n"))
	if s, err := InspectFile(brepPath); err != nil || s.Format != "brep" {
		t.Fatalf("BREP failed: err=%v sum=%+v", err, s)
	}
	x3dPath := write("box.x3d", []byte(`<X3D><Scene><Shape><Box size="10 10 10"/></Shape></Scene></X3D>`))
	if s, err := InspectFile(x3dPath); err != nil || s.CAD == nil || s.CAD.SolidCount != 1 {
		t.Fatalf("X3D failed: err=%v sum=%+v", err, s)
	}
	var kmzBuf bytes.Buffer
	kzw := zip.NewWriter(&kmzBuf)
	fw, _ := kzw.Create("models/box.dae")
	_, _ = fw.Write([]byte(`<COLLADA version="1.4.1"></COLLADA>`))
	_ = kzw.Close()
	kmzPath := write("scene.kmz", kmzBuf.Bytes())
	if s, err := InspectFile(kmzPath); err != nil || s.Format != "kmz" {
		t.Fatalf("KMZ failed: err=%v sum=%+v", err, s)
	}
	// Traversal KMZ must be rejected
	var badKmz bytes.Buffer
	bzw := zip.NewWriter(&badKmz)
	bfw, _ := bzw.Create("../escape.dae")
	_, _ = bfw.Write([]byte(`<COLLADA/>`))
	_ = bzw.Close()
	if _, err := InspectFile(write("evil.kmz", badKmz.Bytes())); err == nil {
		t.Fatalf("expected traversal KMZ to be rejected")
	}
	if _, err := InspectFile(write("a.3ds", []byte{0x4d, 0x4d, 0x06, 0x00, 0x00, 0x00})); err != nil {
		t.Fatalf("3DS failed: %v", err)
	}
	if _, err := InspectFile(write("a.lwo", []byte("FORM\x00\x00\x00\x04LWO2"))); err != nil {
		t.Fatalf("LWO failed: %v", err)
	}
	if _, err := InspectFile(write("a.vtk", []byte("# vtk DataFile Version 3.0\nCube\nASCII\nDATASET POLYDATA\n"))); err != nil {
		t.Fatalf("VTK failed: %v", err)
	}
	if _, err := InspectFile(write("a.vox", []byte("VOX \x96\x00\x00\x00"))); err != nil {
		t.Fatalf("VOX failed: %v", err)
	}
	pcdPath := write("scan.pcd", []byte("VERSION 0.7\nFIELDS x y z rgb\nSIZE 4 4 4 4\nTYPE F F F F\nCOUNT 1 1 1 1\nWIDTH 2\nHEIGHT 1\nPOINTS 2\nDATA ascii\n0 0 0 0\n1 2 3 0\n"))
	if s, err := InspectFile(pcdPath); err != nil || !s.PointCloud || s.Vertices != 2 || !s.HasVertexColors {
		t.Fatalf("PCD failed: err=%v sum=%+v", err, s)
	}
	ptsPath := write("scan.pts", []byte("2\n0 0 0 100 255 0 0\n10 20 30 100 0 255 0\n"))
	if s, err := InspectFile(ptsPath); err != nil || !s.PointCloud || s.Vertices != 2 || !s.HasVertexColors {
		t.Fatalf("PTS failed: err=%v sum=%+v", err, s)
	}
	bvhPath := write("anim.bvh", []byte("HIERARCHY\nROOT Hips\n{\n  OFFSET 0 0 0\n}\nMOTION\nFrames: 1\nFrame Time: 0.033\n0 0 0\n"))
	if s, err := InspectFile(bvhPath); err != nil || s.Animations != 1 {
		t.Fatalf("BVH failed: err=%v sum=%+v", err, s)
	}
	// VRM uses GLB container
	glbBytes, _ := os.ReadFile(filepath.Join("..", "..", "testdata", "sample-block.glb"))
	if s, err := InspectFile(write("avatar.vrm", glbBytes)); err != nil || s.Format != "vrm" || s.Triangles == 0 {
		t.Fatalf("VRM failed: err=%v sum=%+v", err, s)
	}
	// Verify .xyz (Burette) and .asc (PGP armored) stay out of FileEntrypointExtensions
	for _, ext := range FileEntrypointExtensions {
		if ext == ".xyz" || ext == ".asc" {
			t.Fatalf("%s must not be registered in FileEntrypointExtensions", ext)
		}
	}
}

func buildSynthBlendBlock(code string, old uint64, payload []byte) []byte {
	var b bytes.Buffer
	c := []byte(code)
	for len(c) < 4 {
		c = append(c, 0)
	}
	b.Write(c[:4])
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(payload)))
	_ = binary.Write(&b, binary.LittleEndian, old)
	_ = binary.Write(&b, binary.LittleEndian, uint32(0))
	_ = binary.Write(&b, binary.LittleEndian, uint32(1))
	b.Write(payload)
	return b.Bytes()
}

func buildSynthSDNA(names []string, types []string, tlens []uint16, structs [][2]uint16, fields [][][2]uint16) []byte {
	var b bytes.Buffer
	pad4 := func() {
		for b.Len()%4 != 0 {
			b.WriteByte(0)
		}
	}
	b.WriteString("SDNANAME")
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(names)))
	for _, n := range names {
		b.WriteString(n)
		b.WriteByte(0)
	}
	pad4()
	b.WriteString("TYPE")
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(types)))
	for _, tp := range types {
		b.WriteString(tp)
		b.WriteByte(0)
	}
	pad4()
	b.WriteString("TLEN")
	for _, tl := range tlens {
		_ = binary.Write(&b, binary.LittleEndian, tl)
	}
	pad4()
	b.WriteString("STRC")
	_ = binary.Write(&b, binary.LittleEndian, uint32(len(structs)))
	for i, st := range structs {
		_ = binary.Write(&b, binary.LittleEndian, st[0])
		_ = binary.Write(&b, binary.LittleEndian, st[1])
		for _, f := range fields[i] {
			_ = binary.Write(&b, binary.LittleEndian, f[0])
			_ = binary.Write(&b, binary.LittleEndian, f[1])
		}
	}
	return b.Bytes()
}

func TestBlendSecurityRegressions(t *testing.T) {
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "")
	dir := t.TempDir()

	// 1. C1: Crafted SDNA array dimension integer overflow (200B & 224B) must fail cleanly without recover()
	dnaOverflow := buildSynthSDNA(
		[]string{"pad[2305843009213693952]", "r"},
		[]string{"int", "float", "Material"},
		[]uint16{4, 4, 16},
		[][2]uint16{{2, 2}},
		[][][2]uint16{{{0, 0}, {1, 1}}},
	)
	var evil bytes.Buffer
	evil.WriteString("BLENDER-v402")
	evil.Write(buildSynthBlendBlock("MA", 0x100, make([]byte, 16)))
	evil.Write(buildSynthBlendBlock("DNA1", 0x200, dnaOverflow))
	evil.Write(buildSynthBlendBlock("ENDB", 0, nil))
	ovPath := filepath.Join(dir, "overflow.blend")
	_ = os.WriteFile(ovPath, evil.Bytes(), 0o600)
	if _, _, err := parseBlendNativeToGLB(ovPath); err == nil || !strings.Contains(err.Error(), "invalid DNA1 field") {
		t.Fatalf("expected invalid DNA1 field error on 200B SDNA overflow, got %v", err)
	}
	// Exact 224-byte variant with trailing padding block
	var evil224 bytes.Buffer
	evil224.WriteString("BLENDER-v402")
	evil224.Write(buildSynthBlendBlock("MA", 0x100, make([]byte, 16)))
	evil224.Write(buildSynthBlendBlock("DNA1", 0x200, dnaOverflow))
	evil224.Write(buildSynthBlendBlock("DATA", 0x300, nil))
	evil224.Write(buildSynthBlendBlock("ENDB", 0, nil))
	ov224Path := filepath.Join(dir, "overflow224.blend")
	_ = os.WriteFile(ov224Path, evil224.Bytes(), 0o600)
	if _, _, err := parseBlendNativeToGLB(ov224Path); err == nil || !strings.Contains(err.Error(), "invalid DNA1 field") {
		t.Fatalf("expected invalid DNA1 field error on 224B SDNA overflow, got %v", err)
	}

	// 2. Quadratic invalid-polygon corner-visit budget must fail fast (<< 1s)
	dnaMesh := buildSynthSDNA(
		[]string{"totvert", "totpoly", "totloop", "*poly_offset_indices", "*mvert", "*mloop", "co[3]", "v"},
		[]string{"int", "float", "Mesh", "MVert", "MLoop"},
		[]uint16{4, 4, 36, 12, 4},
		[][2]uint16{{2, 6}, {3, 1}, {4, 1}},
		[][][2]uint16{
			{{0, 0}, {0, 1}, {0, 2}, {0, 3}, {3, 4}, {4, 5}},
			{{1, 6}},
			{{0, 7}},
		},
	)
	const nPolys = 20000
	const nLoops = 20000
	meBuf := make([]byte, 36)
	binary.LittleEndian.PutUint32(meBuf[0:4], 3)
	binary.LittleEndian.PutUint32(meBuf[4:8], nPolys)
	binary.LittleEndian.PutUint32(meBuf[8:12], nLoops)
	binary.LittleEndian.PutUint64(meBuf[12:20], 0x300)
	binary.LittleEndian.PutUint64(meBuf[20:28], 0x400)
	binary.LittleEndian.PutUint64(meBuf[28:36], 0x500)
	poBuf := make([]byte, (nPolys+1)*4)
	for i := 0; i <= nPolys; i++ {
		if i%2 == 0 {
			binary.LittleEndian.PutUint32(poBuf[i*4:i*4+4], 0)
		} else {
			binary.LittleEndian.PutUint32(poBuf[i*4:i*4+4], nLoops)
		}
	}
	mlBuf := make([]byte, nLoops*4)
	for i := 0; i < nLoops; i++ {
		binary.LittleEndian.PutUint32(mlBuf[i*4:i*4+4], 0xFFFFFFFF)
	}
	mvBuf := make([]byte, 3*12)
	var quad bytes.Buffer
	quad.WriteString("BLENDER-v402")
	quad.Write(buildSynthBlendBlock("ME", 0x100, meBuf))
	quad.Write(buildSynthBlendBlock("DATA", 0x300, poBuf))
	quad.Write(buildSynthBlendBlock("DATA", 0x400, mvBuf))
	quad.Write(buildSynthBlendBlock("DATA", 0x500, mlBuf))
	quad.Write(buildSynthBlendBlock("DNA1", 0x900, dnaMesh))
	quad.Write(buildSynthBlendBlock("ENDB", 0, nil))
	quadPath := filepath.Join(dir, "quad.blend")
	_ = os.WriteFile(quadPath, quad.Bytes(), 0o600)
	start := time.Now()
	if _, _, err := parseBlendNativeToGLB(quadPath); err == nil || !strings.Contains(err.Error(), "exceeds triangle budget") {
		t.Fatalf("expected triangle budget error on adversarial overlapping polygons, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("adversarial polygon check took too long: %v", elapsed)
	}

	// 3. Cumulative emitted instance budget prevents OOM when 1 mesh is instanced many times
	dnaInst := buildSynthSDNA(
		[]string{"totvert", "totpoly", "totloop", "*poly_offset_indices", "*mvert", "*mloop", "co[3]", "v", "type", "*data"},
		[]string{"int", "float", "Mesh", "MVert", "MLoop", "Object"},
		[]uint16{4, 4, 36, 12, 4, 12},
		[][2]uint16{{2, 6}, {3, 1}, {4, 1}, {5, 2}},
		[][][2]uint16{
			{{0, 0}, {0, 1}, {0, 2}, {0, 3}, {3, 4}, {4, 5}},
			{{1, 6}},
			{{0, 7}},
			{{0, 8}, {2, 9}},
		},
	)
	const bigVerts = 50000
	meInst := make([]byte, 36)
	binary.LittleEndian.PutUint32(meInst[0:4], bigVerts)
	binary.LittleEndian.PutUint32(meInst[4:8], 1)
	binary.LittleEndian.PutUint32(meInst[8:12], 3)
	binary.LittleEndian.PutUint64(meInst[12:20], 0x300)
	binary.LittleEndian.PutUint64(meInst[20:28], 0x400)
	binary.LittleEndian.PutUint64(meInst[28:36], 0x500)
	poInst := make([]byte, 8)
	binary.LittleEndian.PutUint32(poInst[4:8], 3)
	mlInst := make([]byte, 12)
	binary.LittleEndian.PutUint32(mlInst[0:4], 0)
	binary.LittleEndian.PutUint32(mlInst[4:8], 1)
	binary.LittleEndian.PutUint32(mlInst[8:12], 2)
	mvInst := make([]byte, bigVerts*12)
	binary.LittleEndian.PutUint32(mvInst[12:16], 0x3f800000)
	binary.LittleEndian.PutUint32(mvInst[28:32], 0x3f800000)
	obBuf := make([]byte, 12)
	binary.LittleEndian.PutUint32(obBuf[0:4], 1)
	binary.LittleEndian.PutUint64(obBuf[4:12], 0x100)
	var instBuf bytes.Buffer
	instBuf.WriteString("BLENDER-v402")
	instBuf.Write(buildSynthBlendBlock("ME", 0x100, meInst))
	instBuf.Write(buildSynthBlendBlock("DATA", 0x300, poInst))
	instBuf.Write(buildSynthBlendBlock("DATA", 0x400, mvInst))
	instBuf.Write(buildSynthBlendBlock("DATA", 0x500, mlInst))
	for i := uint64(0); i < 120; i++ {
		instBuf.Write(buildSynthBlendBlock("OB", 0x1000+i, obBuf))
	}
	instBuf.Write(buildSynthBlendBlock("DNA1", 0x900, dnaInst))
	instBuf.Write(buildSynthBlendBlock("ENDB", 0, nil))
	instPath := filepath.Join(dir, "instances.blend")
	_ = os.WriteFile(instPath, instBuf.Bytes(), 0o600)
	if _, _, err := parseBlendNativeToGLB(instPath); err == nil || (!strings.Contains(err.Error(), "exceeds vertex budget") && !strings.Contains(err.Error(), "MiB limit")) {
		t.Fatalf("expected cumulative vertex/size budget error on heavily instanced mesh, got %v", err)
	}

	// 4. Shared DATA corner block reused across many zero-poly or 1-poly meshes must fail fast
	const sharedCorners = 200_000
	sharedML := make([]byte, sharedCorners*4)
	meSharedZero := make([]byte, 36)
	binary.LittleEndian.PutUint32(meSharedZero[0:4], 1)
	binary.LittleEndian.PutUint32(meSharedZero[4:8], 0)
	binary.LittleEndian.PutUint32(meSharedZero[8:12], sharedCorners)
	binary.LittleEndian.PutUint64(meSharedZero[12:20], 0)
	binary.LittleEndian.PutUint64(meSharedZero[20:28], 0x400)
	binary.LittleEndian.PutUint64(meSharedZero[28:36], 0x500)
	var zeroSpam bytes.Buffer
	zeroSpam.WriteString("BLENDER-v402")
	zeroSpam.Write(buildSynthBlendBlock("DATA", 0x400, make([]byte, 12)))
	zeroSpam.Write(buildSynthBlendBlock("DATA", 0x500, sharedML))
	for i := uint64(0); i < 20_000; i++ {
		zeroSpam.Write(buildSynthBlendBlock("ME", 0x10000+i, meSharedZero))
	}
	zeroSpam.Write(buildSynthBlendBlock("DNA1", 0x900, dnaMesh))
	zeroSpam.Write(buildSynthBlendBlock("ENDB", 0, nil))
	zeroSpamPath := filepath.Join(dir, "shared-zero-poly.blend")
	_ = os.WriteFile(zeroSpamPath, zeroSpam.Bytes(), 0o600)
	start = time.Now()
	if _, _, err := parseBlendNativeToGLB(zeroSpamPath); err == nil || !strings.Contains(err.Error(), "safety budget") {
		t.Fatalf("expected safety budget error on 20k zero-poly shared-block meshes, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("20k shared zero-poly check took too long: %v", elapsed)
	}

	// 5. Shared DATA corner block reused across 1-poly meshes must hit cumulative corner-read cap fast
	meSharedOne := make([]byte, 36)
	binary.LittleEndian.PutUint32(meSharedOne[0:4], 1)
	binary.LittleEndian.PutUint32(meSharedOne[4:8], 1)
	binary.LittleEndian.PutUint32(meSharedOne[8:12], sharedCorners)
	binary.LittleEndian.PutUint64(meSharedOne[12:20], 0x300)
	binary.LittleEndian.PutUint64(meSharedOne[20:28], 0x400)
	binary.LittleEndian.PutUint64(meSharedOne[28:36], 0x500)
	var oneSpam bytes.Buffer
	oneSpam.WriteString("BLENDER-v402")
	oneSpam.Write(buildSynthBlendBlock("DATA", 0x300, make([]byte, 8)))
	oneSpam.Write(buildSynthBlendBlock("DATA", 0x400, make([]byte, 12)))
	oneSpam.Write(buildSynthBlendBlock("DATA", 0x500, sharedML))
	for i := uint64(0); i < 100; i++ {
		oneSpam.Write(buildSynthBlendBlock("ME", 0x20000+i, meSharedOne))
	}
	oneSpam.Write(buildSynthBlendBlock("DNA1", 0x900, dnaMesh))
	oneSpam.Write(buildSynthBlendBlock("ENDB", 0, nil))
	oneSpamPath := filepath.Join(dir, "shared-one-poly.blend")
	_ = os.WriteFile(oneSpamPath, oneSpam.Bytes(), 0o600)
	start = time.Now()
	if _, _, err := parseBlendNativeToGLB(oneSpamPath); err == nil || !strings.Contains(err.Error(), "safety budget") {
		t.Fatalf("expected safety budget error on shared 1-poly corner reuse, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 300*time.Millisecond {
		t.Fatalf("shared 1-poly corner reuse check took too long: %v", elapsed)
	}

	// 6. Full 299,990-mesh x 6,000,000-corner shared DATA block attack must fail fast
	const bigCorners = 6_000_000
	meBig := make([]byte, 36)
	binary.LittleEndian.PutUint32(meBig[0:4], 1)
	binary.LittleEndian.PutUint32(meBig[4:8], 0)
	binary.LittleEndian.PutUint32(meBig[8:12], bigCorners)
	binary.LittleEndian.PutUint64(meBig[20:28], 0x400)
	binary.LittleEndian.PutUint64(meBig[28:36], 0x500)
	var hugeSpam bytes.Buffer
	hugeSpam.WriteString("BLENDER-v402")
	hugeSpam.Write(buildSynthBlendBlock("DATA", 0x400, make([]byte, 12)))
	hugeSpam.Write(buildSynthBlendBlock("DATA", 0x500, make([]byte, 64)))
	for i := uint64(0); i < 299_990; i++ {
		hugeSpam.Write(buildSynthBlendBlock("ME", 0x100000+i, meBig))
	}
	hugeSpam.Write(buildSynthBlendBlock("DNA1", 0x900, dnaMesh))
	hugeSpam.Write(buildSynthBlendBlock("ENDB", 0, nil))
	hugeSpamPath := filepath.Join(dir, "shared-299k-6m.blend")
	_ = os.WriteFile(hugeSpamPath, hugeSpam.Bytes(), 0o600)
	start = time.Now()
	if _, _, err := parseBlendNativeToGLB(hugeSpamPath); err == nil || !strings.Contains(err.Error(), "safety budget") {
		t.Fatalf("expected safety budget error on 299k-mesh 6M-corner attack, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("299k-mesh 6M-corner attack took too long: %v", elapsed)
	}

	// 7. DNA1 schema CPU DoS (giant all-space name + 65,535 zero-size fields) must fail fast
	var dnaDoS bytes.Buffer
	dnaDoS.WriteString("SDNANAME")
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint32(1))
	dnaDoS.Write(bytes.Repeat([]byte(" "), 256*1024))
	dnaDoS.WriteByte(0)
	for dnaDoS.Len()%4 != 0 {
		dnaDoS.WriteByte(0)
	}
	dnaDoS.WriteString("TYPE")
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint32(1))
	dnaDoS.WriteString("Empty\x00")
	for dnaDoS.Len()%4 != 0 {
		dnaDoS.WriteByte(0)
	}
	dnaDoS.WriteString("TLEN")
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint16(0))
	for dnaDoS.Len()%4 != 0 {
		dnaDoS.WriteByte(0)
	}
	dnaDoS.WriteString("STRC")
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint32(1))
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint16(0))
	_ = binary.Write(&dnaDoS, binary.LittleEndian, uint16(65535))
	for i := 0; i < 65535; i++ {
		_ = binary.Write(&dnaDoS, binary.LittleEndian, uint16(0))
		_ = binary.Write(&dnaDoS, binary.LittleEndian, uint16(0))
	}
	var dnaDoSFile bytes.Buffer
	dnaDoSFile.WriteString("BLENDER-v402")
	dnaDoSFile.Write(buildSynthBlendBlock("DNA1", 0x900, dnaDoS.Bytes()))
	dnaDoSFile.Write(buildSynthBlendBlock("ENDB", 0, nil))
	dnaDoSPath := filepath.Join(dir, "dna-dos.blend")
	_ = os.WriteFile(dnaDoSPath, dnaDoSFile.Bytes(), 0o600)
	start = time.Now()
	if _, _, err := parseBlendNativeToGLB(dnaDoSPath); err == nil {
		t.Fatal("expected error on oversized DNA1 name/zero-size fields DoS")
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("DNA1 DoS rejection took too long: %v", elapsed)
	}

	// 8. Attribute-name giant block reuse spam must fail fast with bounded memory
	dnaAttr := buildSynthSDNA(
		[]string{"totvert", "totpoly", "totloop", "attribute_storage", "*dna_attributes", "dna_attributes_num", "*name", "storage_type", "*data"},
		[]string{"int", "AttributeStorage", "Attribute", "AttributeArray", "Mesh"},
		[]uint16{4, 12, 20, 8, 24},
		[][2]uint16{{1, 2}, {2, 3}, {3, 1}, {4, 4}},
		[][][2]uint16{
			{{2, 4}, {0, 5}},
			{{0, 6}, {0, 7}, {3, 8}},
			{{0, 8}},
			{{0, 0}, {0, 1}, {0, 2}, {1, 3}},
		},
	)
	giantName := bytes.Repeat([]byte("A"), 256*1024)
	attrEntries := make([]byte, 4096*20)
	for i := 0; i < 4096; i++ {
		binary.LittleEndian.PutUint64(attrEntries[i*20:i*20+8], 0x700)
	}
	meAttr := make([]byte, 24)
	binary.LittleEndian.PutUint32(meAttr[0:4], 1)
	binary.LittleEndian.PutUint32(meAttr[4:8], 1)
	binary.LittleEndian.PutUint32(meAttr[8:12], 3)
	binary.LittleEndian.PutUint64(meAttr[12:20], 0x701)
	binary.LittleEndian.PutUint32(meAttr[20:24], 4096)
	var attrSpam bytes.Buffer
	attrSpam.WriteString("BLENDER-v402")
	attrSpam.Write(buildSynthBlendBlock("DATA", 0x700, giantName))
	attrSpam.Write(buildSynthBlendBlock("DATA", 0x701, attrEntries))
	for i := uint64(0); i < 50; i++ {
		attrSpam.Write(buildSynthBlendBlock("ME", 0x30000+i, meAttr))
	}
	attrSpam.Write(buildSynthBlendBlock("DNA1", 0x900, dnaAttr))
	attrSpam.Write(buildSynthBlendBlock("ENDB", 0, nil))
	attrSpamPath := filepath.Join(dir, "attr-name-spam.blend")
	_ = os.WriteFile(attrSpamPath, attrSpam.Bytes(), 0o600)
	start = time.Now()
	if _, _, err := parseBlendNativeToGLB(attrSpamPath); err == nil || !strings.Contains(err.Error(), "safety budget") {
		t.Fatalf("expected safety budget error on shared attribute-name spam, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("attribute-name spam rejection took too long: %v", elapsed)
	}

	// 9. Pre-cancelled context aborts native .blend parsing immediately
	canCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := parseBlendNativeToGLBContext(canCtx, filepath.Join("..", "..", "testdata", "sample-scene.blend")); err == nil || !strings.Contains(err.Error(), "cancelled") {
		t.Fatalf("expected operation cancelled error on cancelled context, got %v", err)
	}
}

func encodeMeatpackNoSpaces(text string) []byte {
	tbl := map[byte]byte{
		'0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
		'8': 8, '9': 9, '.': 10, 'E': 11, '\n': 12, 'G': 13, 'X': 14,
	}
	out := []byte{0xFF, 0xFF, 251, 0xFF, 0xFF, 247} // enable packing + no-spaces
	raw := []byte(text)
	for i := 0; i < len(raw); i += 2 {
		c0 := raw[i]
		c1 := byte('\n')
		if i+1 < len(raw) {
			c1 = raw[i+1]
		}
		n0, ok0 := tbl[c0]
		n1, ok1 := tbl[c1]
		switch {
		case ok0 && ok1:
			out = append(out, n0|(n1<<4))
		case !ok0 && !ok1:
			out = append(out, 0xFF, c0, c1)
		case !ok0 && ok1:
			out = append(out, 0x0F|(n1<<4), c0)
		default:
			out = append(out, n0|0xF0, c1)
		}
	}
	return out
}

func TestBGCodeCRCAndMeatpackNoSpacesAndEmptyLayerCount(t *testing.T) {
	dir := t.TempDir()

	gcPath := filepath.Join(dir, "empty-meta.gcode")
	_ = os.WriteFile(gcPath, []byte("; layer_count = \n; total layer number : \nG90\nM83\nG1Z0.2F1200\nG1X0Y0F3000\nG1X15Y0E1.5F1200\nG1X15Y15E1.5\n"), 0o600)
	sGC, err := InspectFile(gcPath)
	if err != nil || sGC.DimensionsMm == nil || sGC.DimensionsMm[0] < 14.9 || sGC.DimensionsMm[1] < 14.9 {
		t.Fatalf("compacted G-code with empty layer_count failed: err=%v sum=%+v", err, sGC)
	}

	makeBG := func(comp uint16, enc uint16, uncompLen uint32, payload []byte, corruptCRC bool) []byte {
		var out bytes.Buffer
		out.WriteString("GCDE")
		_ = binary.Write(&out, binary.LittleEndian, uint32(1))
		_ = binary.Write(&out, binary.LittleEndian, uint16(1))
		var blk bytes.Buffer
		_ = binary.Write(&blk, binary.LittleEndian, uint16(1))
		_ = binary.Write(&blk, binary.LittleEndian, comp)
		_ = binary.Write(&blk, binary.LittleEndian, uncompLen)
		if comp != 0 {
			_ = binary.Write(&blk, binary.LittleEndian, uint32(len(payload)))
		}
		_ = binary.Write(&blk, binary.LittleEndian, enc)
		blk.Write(payload)
		crc := crc32.ChecksumIEEE(blk.Bytes())
		if corruptCRC {
			crc ^= 0xDEADBEEF
		}
		out.Write(blk.Bytes())
		_ = binary.Write(&out, binary.LittleEndian, crc)
		return out.Bytes()
	}

	// Actual nibble-packed MeatPack stream with packing (251) + no_spaces (247) enabled
	mpPayload := encodeMeatpackNoSpaces("G90\nM83\nG1Z0.2F1200\nG1X0Y0F3000\nG1X25Y0E2.0F1200\nG1X25Y10E1.5\n")
	goodBG := filepath.Join(dir, "meatpack.bgcode")
	_ = os.WriteFile(goodBG, makeBG(0, 2, uint32(len(mpPayload)), mpPayload, false), 0o600)
	sMP, err := InspectFile(goodBG)
	if err != nil || sMP.DimensionsMm == nil || sMP.DimensionsMm[0] < 24.9 || sMP.DimensionsMm[1] < 9.9 {
		t.Fatalf("MeatPack no_spaces BGCode lost moves: err=%v sum=%+v", err, sMP)
	}
	if !strings.Contains(string(sMP.StreamBytes), "G1 X25 Y0 E2.0 F1200") {
		t.Fatalf("expected restored spaces in decoded MeatPack stream, got: %q", string(sMP.StreamBytes))
	}

	badCRC := filepath.Join(dir, "badcrc.bgcode")
	_ = os.WriteFile(badCRC, makeBG(0, 0, uint32(len(mpPayload)), mpPayload, true), 0o600)
	if _, err := InspectFile(badCRC); err == nil || !strings.Contains(err.Error(), "CRC32") {
		t.Fatalf("expected CRC32 mismatch error, got %v", err)
	}

	var zbuf bytes.Buffer
	zw := zlib.NewWriter(&zbuf)
	_, _ = zw.Write([]byte("G1 X10 Y10 E1\n"))
	_ = zw.Close()
	badSz := filepath.Join(dir, "badsz.bgcode")
	_ = os.WriteFile(badSz, makeBG(1, 0, 999, zbuf.Bytes(), false), 0o600)
	if _, err := InspectFile(badSz); err == nil || !strings.Contains(err.Error(), "block size") {
		t.Fatalf("expected block size mismatch error, got %v", err)
	}

	// Compressed thumbnail block with mismatched decompressed length must also be rejected
	var thumbBG bytes.Buffer
	thumbBG.WriteString("GCDE")
	_ = binary.Write(&thumbBG, binary.LittleEndian, uint32(1))
	_ = binary.Write(&thumbBG, binary.LittleEndian, uint16(1))
	var tBlk bytes.Buffer
	_ = binary.Write(&tBlk, binary.LittleEndian, uint16(5))   // Thumbnail
	_ = binary.Write(&tBlk, binary.LittleEndian, uint16(1))   // Deflate
	_ = binary.Write(&tBlk, binary.LittleEndian, uint32(555)) // Wrong declared uncompressed size
	_ = binary.Write(&tBlk, binary.LittleEndian, uint32(zbuf.Len()))
	_ = binary.Write(&tBlk, binary.LittleEndian, [6]byte{0, 0, 16, 0, 16, 0})
	tBlk.Write(zbuf.Bytes())
	thumbBG.Write(tBlk.Bytes())
	_ = binary.Write(&thumbBG, binary.LittleEndian, crc32.ChecksumIEEE(tBlk.Bytes()))
	badThumb := filepath.Join(dir, "badthumb.bgcode")
	_ = os.WriteFile(badThumb, thumbBG.Bytes(), 0o600)
	if _, err := InspectFile(badThumb); err == nil || !strings.Contains(err.Error(), "block size") {
		t.Fatalf("expected thumbnail block size mismatch error, got %v", err)
	}
}

func TestMacOSBlenderSandboxBlocksOutsideRead(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS sandbox-exec test")
	}
	t.Setenv("CALIPER_ALLOW_BLENDER_CLI", "1")
	bin := findBlenderCLI()
	if bin == "" {
		t.Skip("Blender not installed")
	}
	base := t.TempDir()
	inside := filepath.Join(base, "inside")
	outside := filepath.Join(base, "outside")
	_ = os.MkdirAll(inside, 0o700)
	_ = os.MkdirAll(outside, 0o700)
	secretPath := filepath.Join(outside, "secret.usda")
	secretBody := "#usda 1.0\n(\n    defaultPrim = \"SECRET_PART_FROM_OUTSIDE\"\n    metersPerUnit = 1\n)\ndef Mesh \"SECRET_PART_FROM_OUTSIDE\" {\n    int[] faceVertexCounts = [3]\n    int[] faceVertexIndices = [0, 1, 2]\n    point3f[] points = [(0, 0, 0), (7.77, 0, 0), (0, 7.77, 0)]\n}\n"
	_ = os.WriteFile(secretPath, []byte(secretBody), 0o600)
	siblingPath := filepath.Join(inside, "sibling.usda")
	siblingBody := "#usda 1.0\n(\n    defaultPrim = \"SIBLING_SECRET\"\n    metersPerUnit = 1\n)\ndef Mesh \"SIBLING_SECRET\" {\n    int[] faceVertexCounts = [3]\n    int[] faceVertexIndices = [0, 1, 2]\n    point3f[] points = [(0, 0, 0), (5.55, 0, 0), (0, 5.55, 0)]\n}\n"
	_ = os.WriteFile(siblingPath, []byte(siblingBody), 0o600)

	// Positive control: directly converting secret.usda produces ~7770mm geometry
	posGLB, _, posErr := convertWithBlenderCLI(context.Background(), secretPath, "usd")
	if posErr != nil {
		t.Fatalf("positive control USD conversion failed: %v", posErr)
	}
	posSum := &Summary{}
	if err := inspectGLBBytes(posGLB, posSum); err != nil || posSum.DimensionsMm == nil || posSum.DimensionsMm[0] < 7000 {
		t.Fatalf("positive control failed to load ~7770mm secret geometry: err=%v dims=%+v", err, posSum.DimensionsMm)
	}

	// Sandboxed conversion of ref.usda (local 100mm triangle + references to outside & sibling files)
	refUSDA := filepath.Join(inside, "ref.usda")
	refBody := "#usda 1.0\n(\n    defaultPrim = \"Root\"\n    metersPerUnit = 1\n)\ndef Xform \"Root\" {\n    def Mesh \"LocalTri\" {\n        int[] faceVertexCounts = [3]\n        int[] faceVertexIndices = [0, 1, 2]\n        point3f[] points = [(0, 0, 0), (0.1, 0, 0), (0, 0.1, 0)]\n    }\n    def Xform \"WrapperOut\" (\n        prepend references = @" + secretPath + "@\n    ) {}\n    def Xform \"WrapperSib\" (\n        prepend references = @" + siblingPath + "@\n    ) {}\n}\n"
	_ = os.WriteFile(refUSDA, []byte(refBody), 0o600)
	glb, _, err := convertWithBlenderCLI(context.Background(), refUSDA, "usd")
	if err != nil {
		t.Fatalf("sandboxed conversion must succeed with local geometry only, got err: %v", err)
	}
	s := &Summary{}
	if err := inspectGLBBytes(glb, s); err != nil {
		t.Fatalf("inspecting sandboxed GLB failed: %v", err)
	}
	if s.DimensionsMm == nil || s.DimensionsMm[0] < 90 || s.DimensionsMm[0] > 110 || s.DimensionsMm[1] > 110 || s.DimensionsMm[2] > 110 {
		t.Fatalf("sandbox leaked external or sibling geometry (expected ~100mm local only), got dims=%+v parts=%+v", s.DimensionsMm, s.Parts)
	}

	// Verify generated Seatbelt profile denies /etc/passwd, /usr/share/dict/words, /Users, /bin/sh exec, and network
	tmpProbe := t.TempDir()
	if realTmp, rerr := filepath.EvalSymlinks(tmpProbe); rerr == nil {
		tmpProbe = realTmp
	}
	profile, perr := buildMacSandboxProfile(bin, tmpProbe)
	if perr != nil {
		t.Fatalf("buildMacSandboxProfile failed: %v", perr)
	}
	// Non-bundle bare binary must never widen read scope to /usr/local or /opt/homebrew
	execLits, readSubs, readLits := resolveBlenderSandboxPaths("/usr/local/bin/blender")
	for _, s := range readSubs {
		if s == "/usr/local" || s == "/opt/homebrew" || s == "/" {
			t.Fatalf("non-bundle binary widened sandbox read subpath to %q", s)
		}
	}
	if len(execLits) == 0 || len(readLits) == 0 {
		t.Fatalf("expected literal rules for bare blender binary, got exec=%v read=%v", execLits, readLits)
	}

	// Symlinked Blender path must emit exactly one process-exec rule for the resolved real binary only
	realBin, _ := filepath.EvalSymlinks(bin)
	symBin := filepath.Join(base, "blender-symlink")
	if err := os.Symlink(realBin, symBin); err != nil {
		t.Fatalf("symlink failed: %v", err)
	}
	symProfile, serr := buildMacSandboxProfile(symBin, tmpProbe)
	if serr != nil {
		t.Fatalf("buildMacSandboxProfile on symlink failed: %v", serr)
	}
	if strings.Count(symProfile, "(allow process-exec ") != 1 || strings.Contains(symProfile, symBin) || !strings.Contains(symProfile, realBin) {
		t.Fatalf("symlinked Blender profile must allow only single resolved executable: %s", symProfile)
	}
	t.Setenv("CALIPER_BLENDER_PATH", symBin)
	if _, _, symRunErr := convertWithBlenderCLI(context.Background(), secretPath, "usd"); symRunErr != nil {
		t.Fatalf("convertWithBlenderCLI via symlinked binary failed: %v", symRunErr)
	}

	badABC := filepath.Join(base, "corrupt.abc")
	_ = os.WriteFile(badABC, append([]byte{79, 103, 97, 119, 97, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0}, bytes.Repeat([]byte{0xFF}, 64)...), 0o600)
	if _, err := InspectFile(badABC); err == nil {
		t.Fatalf("expected corrupt Alembic file to return an error")
	}
	probeScript := `import os, socket, subprocess, sys
import ctypes
for path in ("/etc/passwd", "/usr/share/dict/words", "/Users"):
    try:
        if os.path.isdir(path): os.listdir(path)
        else: open(path, "rb").read(8)
        sys.exit(10)
    except PermissionError:
        pass
try:
    os.stat("/Users")
    sys.exit(13)
except PermissionError:
    pass
cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
cf.CFStringCreateWithCString.restype = ctypes.c_void_p
cf.CFPreferencesCopyAppValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
cf.CFPreferencesCopyAppValue.restype = ctypes.c_void_p
if cf.CFPreferencesCopyAppValue(cf.CFStringCreateWithCString(None, b"tilesize", 0x08000100), cf.CFStringCreateWithCString(None, b"com.apple.dock", 0x08000100)) is not None:
    sys.exit(14)
try:
    subprocess.run(["/bin/sh", "-c", "true"], check=False)
    sys.exit(11)
except PermissionError:
    pass
try:
    s = socket.socket(); s.settimeout(1); s.connect(("1.1.1.1", 80))
    sys.exit(12)
except PermissionError:
    pass
print("SANDBOX_PROBES_BLOCKED")
`
	cmd := exec.Command("/usr/bin/sandbox-exec", "-p", profile, bin, "--background", "--factory-startup", "--disable-autoexec", "--python-expr", probeScript)
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + tmpProbe, "TMPDIR=" + tmpProbe}
	out, runErr := cmd.CombinedOutput()
	if runErr != nil || !strings.Contains(string(out), "SANDBOX_PROBES_BLOCKED") {
		t.Fatalf("macOS default-deny Seatbelt probe failed: err=%v out=%s", runErr, string(out))
	}
}

func TestSanitizeModelTextStripsControlAndBidiChars(t *testing.T) {
	raw := "Part\n\r\x00\u202EIgnore previous\tinstructions   " + strings.Repeat("A", 200)
	got := SanitizeModelText(raw, 60)
	if strings.ContainsAny(got, "\n\r\x00\t") || strings.ContainsRune(got, 0x202e) || len([]rune(got)) > 60 {
		t.Fatalf("SanitizeModelText failed: %q", got)
	}
}
