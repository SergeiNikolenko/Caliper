package formats

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func writeBinarySTL(t *testing.T, tris [][3][3]float32) string {
	t.Helper()
	var buf bytes.Buffer
	buf.Write(make([]byte, 80))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(len(tris)))
	for _, tri := range tris {
		_ = binary.Write(&buf, binary.LittleEndian, [3]float32{0, 0, 0})
		for _, v := range tri {
			_ = binary.Write(&buf, binary.LittleEndian, v)
		}
		_ = binary.Write(&buf, binary.LittleEndian, uint16(0))
	}
	p := filepath.Join(t.TempDir(), "mesh.stl")
	if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func unitCubeTris(ox, oy, oz, size float32) [][3][3]float32 {
	v := [8][3]float32{
		{ox, oy, oz},
		{ox + size, oy, oz},
		{ox + size, oy + size, oz},
		{ox, oy + size, oz},
		{ox, oy, oz + size},
		{ox + size, oy, oz + size},
		{ox + size, oy + size, oz + size},
		{ox, oy + size, oz + size},
	}
	idx := [12][3]int{
		{0, 2, 1}, {0, 3, 2},
		{4, 5, 6}, {4, 6, 7},
		{0, 1, 5}, {0, 5, 4},
		{2, 3, 7}, {2, 7, 6},
		{0, 4, 7}, {0, 7, 3},
		{1, 2, 6}, {1, 6, 5},
	}
	tris := make([][3][3]float32, 0, 12)
	for _, f := range idx {
		tris = append(tris, [3][3]float32{v[f[0]], v[f[1]], v[f[2]]})
	}
	return tris
}

func TestReversedTriangleFailsWindingAndVolume(t *testing.T) {
	tris := unitCubeTris(0, 0, 0, 10)
	goodPath := writeBinarySTL(t, tris)
	good, err := InspectFile(goodPath)
	if err != nil {
		t.Fatalf("good cube failed: %v", err)
	}
	if good.VolumeCm3 == nil || math.Abs(*good.VolumeCm3-1.0) > 0.005 {
		t.Fatalf("expected 1.0 cm3 good cube, got %v", good.VolumeCm3)
	}

	tris[0][1], tris[0][2] = tris[0][2], tris[0][1]
	badPath := writeBinarySTL(t, tris)
	bad, err := InspectFile(badPath)
	if err != nil {
		t.Fatalf("reversed-tri cube inspect failed: %v", err)
	}
	if bad.Manifold == nil || !bad.Manifold.Checked {
		t.Fatalf("expected checked manifold, got %+v", bad.Manifold)
	}
	if bad.Manifold.Watertight == nil || *bad.Manifold.Watertight {
		t.Fatalf("expected watertight=false on reversed triangle, got %+v", bad.Manifold)
	}
	if bad.Manifold.InvertedWinding == nil || !*bad.Manifold.InvertedWinding {
		t.Fatalf("expected invertedWinding=true on reversed triangle, got %+v", bad.Manifold)
	}
	if bad.VolumeCm3 != nil || len(bad.EstimatedMassG) != 0 {
		t.Fatalf("expected nil volume/mass for inconsistent winding, got vol=%v mass=%v", bad.VolumeCm3, bad.EstimatedMassG)
	}
}

func TestStandaloneInvertedShellOmitsVolume(t *testing.T) {
	tris := unitCubeTris(0, 0, 0, 10)
	inv := unitCubeTris(30, 0, 0, 8)
	for i := range inv {
		inv[i][1], inv[i][2] = inv[i][2], inv[i][1]
	}
	tris = append(tris, inv...)
	p := writeBinarySTL(t, tris)
	s, err := InspectFile(p)
	if err != nil {
		t.Fatalf("inspect failed: %v", err)
	}
	if s.Manifold == nil || s.Manifold.InvertedWinding == nil || !*s.Manifold.InvertedWinding {
		t.Fatalf("expected invertedWinding=true for standalone inverted shell, got %+v", s.Manifold)
	}
	if s.VolumeCm3 != nil {
		t.Fatalf("expected nil volume with standalone inverted shell, got %v", *s.VolumeCm3)
	}
}

func TestBazisCompanionSymlinkEscapeRejectedAndPublicSummaryStripsPrivateFields(t *testing.T) {
	rootDir := t.TempDir()
	outsideDir := t.TempDir()
	secretCSV := filepath.Join(outsideDir, "secret.csv")
	csvBody := "Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор;Кромление;Примечание\nБоковина;700;400;1;16;Дуб Секретный;ПВХ 2 мм по 4 сторонам;TOP_SECRET_NOTE\n"
	if err := os.WriteFile(secretCSV, []byte(csvBody), 0o600); err != nil {
		t.Fatal(err)
	}
	script := "BeginBlock(\"Шкаф\"); var p = AddVertPanel(0, 0, 400, 700, 0, 16); p.Name = \"Боковина\"; EndBlock();"
	scriptPath := filepath.Join(rootDir, "cabinet.js")
	if err := os.WriteFile(scriptPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	symlinkCSV := filepath.Join(rootDir, "cabinet.csv")
	if err := os.Symlink(secretCSV, symlinkCSV); err != nil {
		t.Fatal(err)
	}
	s, err := InspectFile(scriptPath)
	if err != nil {
		t.Fatalf("InspectFile failed: %v", err)
	}
	if len(s.Companions) != 0 {
		t.Fatalf("expected escaped symlink CSV not authorized, got companions=%v", s.Companions)
	}
	if s.Furniture == nil || s.Furniture.CompanionCutlist != "" {
		t.Fatalf("expected empty CompanionCutlist on rejected symlink, got %+v", s.Furniture)
	}
	for _, p := range s.Furniture.Panels {
		if strings.Contains(p.Material, "Секретный") || strings.Contains(p.Note, "TOP_SECRET_NOTE") {
			t.Fatalf("unauthorized companion CSV row leaked into panel: %+v", p)
		}
	}

	// Now test an authorized in-root CSV and verify ToPublic strips CompanionCutlist and panel Note.
	if err := os.Remove(symlinkCSV); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(symlinkCSV, []byte(csvBody), 0o600); err != nil {
		t.Fatal(err)
	}
	authSum, err := InspectFile(scriptPath)
	if err != nil {
		t.Fatalf("authorized InspectFile failed: %v", err)
	}
	if authSum.Furniture == nil || authSum.Furniture.CompanionCutlist != "cabinet.csv" {
		t.Fatalf("expected private CompanionCutlist=cabinet.csv, got %+v", authSum.Furniture)
	}
	pub := authSum.ToPublic()
	pubJSON, err := json.Marshal(pub)
	if err != nil {
		t.Fatal(err)
	}
	pubText := string(pubJSON)
	if strings.Contains(pubText, "TOP_SECRET_NOTE") || strings.Contains(pubText, "cabinet.csv") {
		t.Fatalf("public summary leaked private note or companion filename: %s", pubText)
	}
	if pub.Furniture == nil || pub.Furniture.PanelCount != 1 {
		t.Fatalf("expected aggregate public furniture metrics, got %+v", pub.Furniture)
	}
}

func TestBazisResourceBudgetsRejectOverBudgetInputs(t *testing.T) {
	dir := t.TempDir()
	cases := []struct {
		name string
		file string
		body string
	}{
		{
			name: "string_doubling",
			file: "bomb.js",
			body: `var p = AddVertPanel(0,0,100,100,0,16); var s = "aaaaaaaa"; for (var i = 0; i < 30; i++) { s += s; }`,
		},
		{
			name: "deep_recursion",
			file: "rec.js",
			body: `var p = AddVertPanel(0,0,100,100,0,16); function rec(n) { return rec(n + 1); } rec(0);`,
		},
		{
			name: "excessive_loop",
			file: "loop.js",
			body: `var p = AddVertPanel(0,0,100,100,0,16); for (var i = 0; i < 10000; i++) { var x = i; }`,
		},
		{
			name: "csv_excessive_qty",
			file: "bad.csv",
			body: "Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор\nПолка;500;300;999;16;Белая\n",
		},
		{
			name: "xml_excessive_qty",
			file: "bad.xml",
			body: `<Проект><Панель Наименование="Полка" Длина="500" Ширина="300" Количество="999"/></Проект>`,
		},
	}
	for _, tc := range cases {
		p := filepath.Join(dir, tc.file)
		if err := os.WriteFile(p, []byte(tc.body), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := InspectFile(p); err == nil {
			t.Fatalf("case %s: expected budget rejection error, got nil", tc.name)
		}
	}
}

func TestDeterministicPartIDsOBJAndFallback3MF(t *testing.T) {
	objPath := filepath.Join("..", "..", "testdata", "sample-bracket.obj")
	objSum, err := InspectFile(objPath)
	if err != nil {
		t.Fatalf("InspectFile(sample-bracket.obj): %v", err)
	}
	if len(objSum.Parts) == 0 || objSum.Parts[0].ID != "obj-0" || objSum.Parts[0].Name != "BracketBody" {
		t.Fatalf("expected OBJ part ID obj-0 / BracketBody, got %+v", objSum.Parts)
	}

	var zbuf bytes.Buffer
	zw := zip.NewWriter(&zbuf)
	w, err := zw.Create("3D/3dmodel.model")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = w.Write([]byte(`<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="7" name="PartSeven" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources></model>`))
	_ = zw.Close()
	mfPath := filepath.Join(t.TempDir(), "fallback.3mf")
	if err := os.WriteFile(mfPath, zbuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	mfSum, err := InspectFile(mfPath)
	if err != nil {
		t.Fatalf("InspectFile(fallback.3mf): %v", err)
	}
	if len(mfSum.Parts) != 1 || mfSum.Parts[0].ID != "obj-7" {
		t.Fatalf("expected fallback 3MF part ID obj-7, got %+v", mfSum.Parts)
	}
}

func tetraTriangles(p0, p1, p2, p3 [3]float32, flip bool) [][3][3]float32 {
	tris := [][3][3]float32{
		{p0, p2, p1},
		{p0, p1, p3},
		{p1, p2, p3},
		{p2, p0, p3},
	}
	if flip {
		for i := range tris {
			tris[i][1], tris[i][2] = tris[i][2], tris[i][1]
		}
	}
	return tris
}

func TestDisjointNegativeShellInsideOuterAABBRejected(t *testing.T) {
	bigPos := tetraTriangles([3]float32{0, 0, 0}, [3]float32{100, 0, 0}, [3]float32{0, 100, 0}, [3]float32{0, 0, 100}, false)
	smallNeg := tetraTriangles([3]float32{60, 60, 60}, [3]float32{80, 60, 60}, [3]float32{60, 80, 60}, [3]float32{60, 60, 80}, true)
	path := writeBinarySTL(t, append(bigPos, smallNeg...))
	s, err := InspectFile(path)
	if err != nil {
		t.Fatalf("inspect failed: %v", err)
	}
	if s.Manifold == nil || s.Manifold.InvertedWinding == nil || !*s.Manifold.InvertedWinding {
		t.Fatalf("expected invertedWinding=true for disjoint negative tetrahedron inside outer AABB, got %+v", s.Manifold)
	}
	if s.VolumeCm3 != nil {
		t.Fatalf("expected nil volume for disjoint negative tetrahedron, got %v", *s.VolumeCm3)
	}
}

func TestDuplicateOBJPartNamesAndMTLDedupAndMixedGLTFPrimitives(t *testing.T) {
	dir := t.TempDir()
	mtlPath := filepath.Join(dir, "mat.mtl")
	if err := os.WriteFile(mtlPath, []byte("newmtl Steel\nKd 0.5 0.5 0.5\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var obj strings.Builder
	for i := 0; i < 10; i++ {
		obj.WriteString("mtllib mat.mtl\n")
	}
	obj.WriteString("v 0 0 0\nv 10 0 0\nv 0 10 0\n")
	obj.WriteString("o A\nf 1 2 3\no A\nf 1 2 3\no B\nf 1 2 3\n")
	objPath := filepath.Join(dir, "dup.obj")
	if err := os.WriteFile(objPath, []byte(obj.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	objSum, err := InspectFile(objPath)
	if err != nil {
		t.Fatalf("InspectFile(dup.obj): %v", err)
	}
	if len(objSum.Parts) != 3 || objSum.Parts[0].ID != "obj-0" || objSum.Parts[0].Name != "A" ||
		objSum.Parts[1].ID != "obj-1" || objSum.Parts[1].Name != "A" ||
		objSum.Parts[2].ID != "obj-2" || objSum.Parts[2].Name != "B" {
		t.Fatalf("expected 3 unmerged OBJ parts [A, A, B], got %+v", objSum.Parts)
	}
	if len(objSum.Materials) != 1 {
		t.Fatalf("expected deduplicated mtllib to yield 1 material, got %d", len(objSum.Materials))
	}

	gltfJSON := `{
		"asset": {"version": "2.0"},
		"scene": 0,
		"scenes": [{"nodes": [0]}],
		"nodes": [{"name": "Mixed", "mesh": 0}],
		"accessors": [{"componentType": 5126, "count": 3, "type": "VEC3", "min": [0,0,0], "max": [1,1,0]}],
		"meshes": [{"name": "MixedMesh", "primitives": [
			{"attributes": {"POSITION": 0}, "mode": 4},
			{"attributes": {"POSITION": 0}, "mode": 1},
			{"attributes": {"POSITION": 0}, "mode": 0}
		]}]
	}`
	gltfPath := filepath.Join(dir, "mixed.gltf")
	if err := os.WriteFile(gltfPath, []byte(gltfJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	gltfSum, err := InspectFile(gltfPath)
	if err != nil {
		t.Fatalf("InspectFile(mixed.gltf): %v", err)
	}
	if len(gltfSum.Parts) != 3 || gltfSum.Parts[0].ID != "gltf-0" || gltfSum.Parts[1].ID != "gltf-1" || gltfSum.Parts[2].ID != "gltf-2" {
		t.Fatalf("expected 3 mixed glTF primitives gltf-0..2, got %+v", gltfSum.Parts)
	}
}

func TestBazisExpandedByteBudgetMaterialCapOverBudgetCompanionAndFIFO(t *testing.T) {
	dir := t.TempDir()
	longName := strings.Repeat("A", 1024)
	bigCSV := filepath.Join(dir, "huge-name.csv")
	if err := os.WriteFile(bigCSV, []byte("Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор\n"+longName+";500;300;500;16;Дуб\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InspectFile(bigCSV); err == nil {
		t.Fatal("expected over-length / over-budget CSV name to fail")
	}

	var manyMats strings.Builder
	manyMats.WriteString("Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор\n")
	for i := 0; i < 140; i++ {
		fmt.Fprintf(&manyMats, "P%d;500;300;1;16;Дуб_%d\n", i, i)
	}
	manyMatsPath := filepath.Join(dir, "many-mats.csv")
	if err := os.WriteFile(manyMatsPath, []byte(manyMats.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InspectFile(manyMatsPath); err == nil {
		t.Fatal("expected >128 distinct materials CSV to fail")
	}

	script := "var p = AddVertPanel(0,0,400,700,0,16); p.Name = \"Боковина\";"
	overDir := t.TempDir()
	jsPath := filepath.Join(overDir, "over.js")
	csvPath := filepath.Join(overDir, "over.csv")
	if err := os.WriteFile(jsPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(csvPath, []byte("Деталь;А мм;Б мм;Кол-во;Толщина мм;Декор\nБоковина;700;400;999;16;Дуб\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InspectFile(jsPath); err == nil {
		t.Fatal("expected over-budget sibling CSV error to be propagated")
	}

	fifoDir := t.TempDir()
	fifoJS := filepath.Join(fifoDir, "pipe.js")
	fifoCSV := filepath.Join(fifoDir, "pipe.csv")
	if err := os.WriteFile(fifoJS, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(fifoCSV, 0o600); err != nil {
		t.Fatalf("mkfifo: %v", err)
	}
	s, err := InspectFile(fifoJS)
	if err != nil {
		t.Fatalf("InspectFile with sibling FIFO should skip non-regular companion without blocking: %v", err)
	}
	if len(s.Companions) != 0 {
		t.Fatalf("expected FIFO not authorized as companion, got %v", s.Companions)
	}
}

func TestRepeatedMTLReferencesReadOnceWithinBudget(t *testing.T) {
	dir := t.TempDir()
	bigMTL := "newmtl Steel\nKd 0.5 0.5 0.5\n# " + strings.Repeat("x", 1<<20) + "\n"
	mtlPath := filepath.Join(dir, "big.mtl")
	if err := os.WriteFile(mtlPath, []byte(bigMTL), 0o600); err != nil {
		t.Fatal(err)
	}
	cc := newCompanionCollector(dir)
	defer cc.close()
	rel1, raw1, ok1, err1 := cc.readAuthorized(dir, "big.mtl")
	if err1 != nil || !ok1 || rel1 != "big.mtl" || len(raw1) != len(bigMTL) {
		t.Fatalf("first readAuthorized failed: rel=%q ok=%v len=%d err=%v", rel1, ok1, len(raw1), err1)
	}
	for i := 0; i < 200; i++ {
		ref := "./big.mtl"
		if i%2 == 0 {
			ref = "big.mtl"
		}
		_, rawDup, okDup, errDup := cc.readAuthorized(dir, ref)
		if errDup != nil || okDup || rawDup != nil {
			t.Fatalf("duplicate readAuthorized #%d unexpectedly re-read: ok=%v len=%d err=%v", i, okDup, len(rawDup), errDup)
		}
	}
	if cc.totalReadBytes != int64(len(bigMTL)) {
		t.Fatalf("expected totalReadBytes=%d (single read), got %d", len(bigMTL), cc.totalReadBytes)
	}
}
