package formats

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func repoFile(t *testing.T, rel string) string {
	t.Helper()
	p, err := filepath.Abs(filepath.Join("..", "..", rel))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func writeZipEntries(t *testing.T, path string, entries map[string]string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestInspectBundledSTLAndFixtures(t *testing.T) {
	s, err := InspectFile(repoFile(t, "plugin/assets/examples/calibration-cube.stl"))
	if err != nil {
		t.Fatalf("InspectFile failed: %v", err)
	}
	if s.Format != "stl" || s.Triangles != 36 {
		t.Fatalf("unexpected format/triangles: %+v", s)
	}
	if s.DimensionsMm == nil || math.Abs(s.DimensionsMm[0]-20) > 0.01 || math.Abs(s.DimensionsMm[2]-20) > 0.01 {
		t.Fatalf("unexpected dimensions: %v", s.DimensionsMm)
	}
	if s.Manifold == nil || !s.Manifold.Checked || s.Manifold.Watertight == nil || !*s.Manifold.Watertight || s.Manifold.Status != "watertight" {
		t.Fatalf("expected watertight calibration cube, got %+v", s.Manifold)
	}
	if s.VolumeCm3 == nil || *s.VolumeCm3 <= 5.0 {
		t.Fatalf("unexpected volume: %v", s.VolumeCm3)
	}

	arch, err := InspectFile(repoFile(t, "testdata/overhang-arch.stl"))
	if err != nil {
		t.Fatalf("overhang-arch failed: %v", err)
	}
	if arch.Manifold == nil || !arch.Manifold.Checked || arch.Manifold.Watertight == nil || !*arch.Manifold.Watertight {
		t.Fatalf("expected watertight overhang arch, got %+v", arch.Manifold)
	}
	if arch.VolumeCm3 == nil || math.Abs(*arch.VolumeCm3-12.16) > 0.1 {
		t.Fatalf("expected arch volume ~12.16 cm3, got %v", arch.VolumeCm3)
	}

	hollow, err := InspectFile(repoFile(t, "testdata/hollow-box.stl"))
	if err != nil {
		t.Fatalf("hollow-box failed: %v", err)
	}
	if hollow.Manifold == nil || !hollow.Manifold.Checked || hollow.Manifold.Watertight == nil || !*hollow.Manifold.Watertight {
		t.Fatalf("expected watertight hollow box, got %+v", hollow.Manifold)
	}
	// (30^2 - 14^2) * 30 / 1000 = 21.12 cm3
	if hollow.VolumeCm3 == nil || math.Abs(*hollow.VolumeCm3-21.12) > 0.1 {
		t.Fatalf("expected hollow volume ~21.12 cm3, got %v", hollow.VolumeCm3)
	}
}

func TestInspectBundled3MF(t *testing.T) {
	s, err := InspectFile(repoFile(t, "plugin/assets/examples/dovetail-assembly.3mf"))
	if err != nil {
		t.Fatalf("InspectFile 3mf failed: %v", err)
	}
	if s.Format != "3mf" || len(s.Parts) != 2 {
		t.Fatalf("expected 2 parts, got %+v", s.Parts)
	}
	if s.Parts[0].Name != "Base_Rail.stl" || s.Parts[1].Name != "Lock_Insert.stl" {
		t.Fatalf("unexpected part names: %+v", s.Parts)
	}
	if s.ThreeMF == nil || s.ThreeMF.EstimatedTimeSec != 1620 || s.ThreeMF.LayerCount != 50 || len(s.ThreeMF.Filaments) != 2 {
		t.Fatalf("unexpected 3mf metadata: %+v", s.ThreeMF)
	}
}

func TestInspectAllFixtures(t *testing.T) {
	cases := []struct {
		rel    string
		format string
		check  func(*testing.T, *Summary)
	}{
		{"testdata/sample-bracket.obj", "obj", func(t *testing.T, s *Summary) {
			if s.Triangles != 12 || len(s.Companions) != 1 || s.Companions[0] != "sample-bracket.mtl" {
				t.Fatalf("unexpected OBJ summary: %+v", s)
			}
		}},
		{"testdata/sample-block.glb", "glb", func(t *testing.T, s *Summary) {
			if s.Triangles != 12 || s.DimensionsMm == nil || math.Abs(s.DimensionsMm[0]-20) > 0.01 || math.Abs(s.DimensionsMm[2]-20) > 0.01 {
				t.Fatalf("expected 20x20x20 mm GLB (from 0.02 m), got %+v", s)
			}
		}},
		{"testdata/sample-scan.ply", "ply", func(t *testing.T, s *Summary) {
			if s.Vertices != 8 || s.Triangles != 12 || !s.HasVertexColors {
				t.Fatalf("unexpected PLY summary: %+v", s)
			}
		}},
		{"testdata/sample-block.step", "step", func(t *testing.T, s *Summary) {
			if s.CAD == nil || !s.CAD.Provisional || s.CAD.SolidCount != 1 || len(s.CAD.ProductNames) != 1 {
				t.Fatalf("unexpected STEP summary: %+v", s.CAD)
			}
		}},
	}
	for _, tc := range cases {
		s, err := InspectFile(repoFile(t, tc.rel))
		if err != nil {
			t.Fatalf("%s failed: %v", tc.rel, err)
		}
		if s.Format != tc.format {
			t.Fatalf("%s format=%s want %s", tc.rel, s.Format, tc.format)
		}
		tc.check(t, s)
	}
}

func TestLargeOpenMeshIsUncheckedNotWatertight(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "large-open.stl")
	const triCount = 250_500
	var buf bytes.Buffer
	buf.Write(make([]byte, 80))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(triCount))
	for i := 0; i < triCount; i++ {
		x := float32(i % 500)
		y := float32(i / 500)
		_ = binary.Write(&buf, binary.LittleEndian, [12]float32{
			0, 0, 1,
			x, y, 0,
			x + 1, y, 0,
			x, y + 1, 0,
		})
		_ = binary.Write(&buf, binary.LittleEndian, uint16(0))
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := InspectFile(path)
	if err != nil {
		t.Fatalf("InspectFile failed: %v", err)
	}
	if s.Manifold == nil || s.Manifold.Checked || s.Manifold.Status != "unchecked" || s.Manifold.Watertight != nil {
		t.Fatalf("expected unchecked manifold on >250k mesh, got %+v", s.Manifold)
	}
	if s.VolumeCm3 != nil || s.EstimatedMassG != nil {
		t.Fatalf("expected nil volume and mass for unchecked mesh, got vol=%v mass=%v", s.VolumeCm3, s.EstimatedMassG)
	}
}

func TestNonFiniteSTLRejected(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "nan.stl")
	var buf bytes.Buffer
	buf.Write(make([]byte, 80))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(1))
	_ = binary.Write(&buf, binary.LittleEndian, [12]float32{
		0, 0, 1,
		float32(math.NaN()), 0, 0,
		1, 0, 0,
		0, 1, 0,
	})
	_ = binary.Write(&buf, binary.LittleEndian, uint16(0))
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InspectFile(path); err == nil {
		t.Fatal("expected error for NaN STL vertex")
	}
}

func TestGLTFNodeTransformsAndMeters(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "scene.gltf")
	doc := map[string]any{
		"asset":  map[string]any{"version": "2.0"},
		"scene":  1,
		"scenes": []any{map[string]any{"nodes": []int{0}}, map[string]any{"nodes": []int{1}}},
		"nodes": []any{
			map[string]any{"name": "Inactive", "mesh": 0, "scale": []float64{10, 10, 10}},
			map[string]any{"name": "ActiveParent", "translation": []float64{1, 0, 0}, "children": []int{2}},
			map[string]any{"name": "Child", "mesh": 0, "scale": []float64{2, 1, 1}},
		},
		"meshes": []any{map[string]any{
			"name":       "Tri",
			"primitives": []any{map[string]any{"attributes": map[string]any{"POSITION": 0}}},
		}},
		"accessors": []any{map[string]any{
			"count": 3,
			"min":   []float64{0, 0, 0},
			"max":   []float64{1, 0.5, 0.25},
		}},
	}
	raw, _ := json.Marshal(doc)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := InspectFile(path)
	if err != nil {
		t.Fatalf("inspectGLTF failed: %v", err)
	}
	// Active scene scales X by 2 (0..2 m = 2000 mm), Y=500 mm, Z=250 mm, translated by +1000 mm in X.
	if s.DimensionsMm == nil || math.Abs(s.DimensionsMm[0]-2000) > 0.1 || math.Abs(s.DimensionsMm[1]-500) > 0.1 || math.Abs(s.DimensionsMm[2]-250) > 0.1 {
		t.Fatalf("unexpected transformed glTF dimensions: %+v", s.DimensionsMm)
	}
	if s.BBox == nil || math.Abs(s.BBox[0]-1000) > 0.1 || math.Abs(s.BBox[3]-3000) > 0.1 {
		t.Fatalf("unexpected transformed glTF bbox: %+v", s.BBox)
	}
}

func Test3MFInchUnitsCycleAndMultiPlate(t *testing.T) {
	dir := t.TempDir()

	// 1. Two 1-inch triangles separated by 2 inches along X -> span = 3 inches = 76.2 mm.
	inchPath := filepath.Join(dir, "inch.3mf")
	writeZipEntries(t, inchPath, map[string]string{
		"3D/3dmodel.model": `<?xml version="1.0" encoding="UTF-8"?>
<model unit="inch" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model"><mesh>
      <vertices><vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/></vertices>
      <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
    </mesh></object>
  </resources>
  <build>
    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
    <item objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>
  </build>
</model>`,
		"Metadata/model_settings.config": `<config>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Plate 1"/>
    <model_instance><metadata key="object_id" value="1"/></model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value="Plate 2"/>
    <model_instance><metadata key="object_id" value="1"/></model_instance>
  </plate>
</config>`,
		"Metadata/slice_info.config": `<config>
  <plate><metadata key="index" value="1"/><metadata key="prediction" value="600"/><metadata key="weight" value="12.5"/></plate>
  <plate><metadata key="index" value="2"/><metadata key="prediction" value="1200"/><metadata key="weight" value="25.0"/></plate>
</config>`,
	})
	s, err := InspectFile(inchPath)
	if err != nil {
		t.Fatalf("inch 3MF failed: %v", err)
	}
	if s.DimensionsMm == nil || math.Abs(s.DimensionsMm[0]-76.2) > 0.05 {
		t.Fatalf("expected 76.2 mm X span, got %v", s.DimensionsMm)
	}
	if len(s.Parts) != 2 || s.Parts[0].PlateID != 1 || s.Parts[1].PlateID != 2 {
		t.Fatalf("expected repeated object instances assigned to Plate 1 and Plate 2, got %+v", s.Parts)
	}
	if s.ThreeMF == nil || len(s.ThreeMF.Plates) != 2 || s.ThreeMF.Plates[1].EstimatedTimeSec != 1200 || s.ThreeMF.Plates[1].EstimatedWeightG != 25.0 {
		t.Fatalf("expected per-plate slice info on Plate 2, got %+v", s.ThreeMF)
	}

	// 2. Cyclic component graph must fail cleanly.
	cyclePath := filepath.Join(dir, "cycle.3mf")
	writeZipEntries(t, cyclePath, map[string]string{
		"3D/3dmodel.model": `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1"><components><component objectid="2"/></components></object>
    <object id="2"><components><component objectid="1"/></components></object>
  </resources>
  <build><item objectid="1"/></build>
</model>`,
	})
	if _, err := InspectFile(cyclePath); err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("expected cycle error, got %v", err)
	}
}

func TestPLYNonFirstXYZAndIGESValidationAndNestedMTL(t *testing.T) {
	dir := t.TempDir()

	// PLY with scalar intensity before x y z and a quad face -> 2 triangles.
	plyPath := filepath.Join(dir, "custom.ply")
	plyData := strings.Join([]string{
		"ply",
		"format ascii 1.0",
		"element vertex 4",
		"property float intensity",
		"property float z",
		"property float x",
		"property float y",
		"element face 1",
		"property list uchar int vertex_indices",
		"end_header",
		"0.5 0 0 0",
		"0.5 0 10 0",
		"0.5 0 10 5",
		"0.5 0 0 5",
		"4 0 1 2 3",
	}, "\n") + "\n"
	if err := os.WriteFile(plyPath, []byte(plyData), 0o600); err != nil {
		t.Fatal(err)
	}
	ps, err := InspectFile(plyPath)
	if err != nil {
		t.Fatalf("PLY failed: %v", err)
	}
	if ps.Triangles != 2 || ps.DimensionsMm == nil || math.Abs(ps.DimensionsMm[0]-10) > 0.01 || math.Abs(ps.DimensionsMm[1]-5) > 0.01 {
		t.Fatalf("unexpected custom PLY summary: %+v", ps)
	}
	if ps.VolumeCm3 != nil {
		t.Fatalf("expected nil volume for open quad PLY, got %v", ps.VolumeCm3)
	}

	// IGES garbage must fail.
	badIges := filepath.Join(dir, "bad.iges")
	_ = os.WriteFile(badIges, []byte("not an iges file\n"), 0o600)
	if _, err := InspectFile(badIges); err == nil {
		t.Fatal("expected error for invalid IGES file")
	}

	// Valid 80-col IGES passes.
	goodIges := filepath.Join(dir, "good.iges")
	rec := func(body string, sec byte, seq int) string {
		if len(body) < 72 {
			body = body + strings.Repeat(" ", 72-len(body))
		}
		return body[:72] + string(sec) + strings.Repeat(" ", 7-len(strconvItoa(seq))) + strconvItoa(seq)
	}
	igesBody := strings.Join([]string{
		rec("Caliper IGES test", 'S', 1),
		rec("1H,,1H;,;", 'G', 1),
		rec("     110       1", 'D', 1),
		rec("110,0.,0.,0.,1.,0.,0.;", 'P', 1),
		rec("S      1G      1D      1P      1", 'T', 1),
	}, "\n") + "\n"
	_ = os.WriteFile(goodIges, []byte(igesBody), 0o600)
	gs, err := InspectFile(goodIges)
	if err != nil || gs.CAD == nil || !gs.CAD.Provisional {
		t.Fatalf("expected valid IGES summary, got %+v err=%v", gs, err)
	}

	// Nested MTL texture resolution relative to MTL directory.
	subDir := filepath.Join(dir, "materials")
	_ = os.MkdirAll(subDir, 0o755)
	_ = os.WriteFile(filepath.Join(subDir, "albedo.png"), []byte("png"), 0o600)
	_ = os.WriteFile(filepath.Join(subDir, "mat.mtl"), []byte("newmtl m\nmap_Kd albedo.png\n"), 0o600)
	objPath := filepath.Join(dir, "nested.obj")
	_ = os.WriteFile(objPath, []byte("mtllib materials/mat.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n"), 0o600)
	osumm, err := InspectFile(objPath)
	if err != nil {
		t.Fatalf("nested OBJ failed: %v", err)
	}
	want := []string{"materials/albedo.png", "materials/mat.mtl"}
	if len(osumm.Companions) != 2 || osumm.Companions[0] != want[0] || osumm.Companions[1] != want[1] {
		t.Fatalf("expected companions %v, got %v", want, osumm.Companions)
	}
}

func strconvItoa(n int) string {
	return string([]byte{'0' + byte(n)})
}
