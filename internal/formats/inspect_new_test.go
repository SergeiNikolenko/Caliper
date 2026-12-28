package formats

import (
	"archive/zip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInspectBazisScriptAndCompanionCSV(t *testing.T) {
	dir := t.TempDir()
	jsPath := filepath.Join(dir, "vanity.js")
	csvPath := filepath.Join(dir, "vanity.csv")
	script := strings.Join([]string{
		"ActiveMaterial.Make(\"ЛДСП Белая P3\", 16);",
		"BeginBlock(\"Тумба\");",
		"BeginBlock(\"Корпус\");",
		"var p1 = AddVertPanel(0, 0, 500, 720, 0); p1.Name = \"Боковина левая\";",
		"var p2 = AddVertPanel(0, 0, 500, 720, 584); p2.Name = \"Боковина правая\";",
		"var p3 = AddHorizPanel(16, 0, 584, 500, 0); p3.Name = \"Дно\";",
		"EndBlock();",
		"BeginBlock(\"Фасады\");",
		"ActiveMaterial.Make(\"ЛДСП Дуб Галифакс\", 18);",
		"var f1 = AddFrontPanel(2, 2, 598, 718, 502); f1.Name = \"Фасад верхний\";",
		"EndBlock();",
		"EndBlock();",
	}, "\n")
	csvData := strings.Join([]string{
		"Деталь;А мм;Б мм;Количество;Толщина мм;Декор;Кромление;Примечание",
		"Боковина левая;720;500;1;16;Белая P3;ABS 1 мм по 4 сторонам;Корпус",
		"Боковина правая;720;500;1;16;Белая P3;ABS 1 мм по 4 сторонам;Корпус",
		"Дно;568;500;1;16;Белая P3;ABS 1 мм по 2 сторонам;Корпус",
		"Фасад верхний;716;596;1;18;Дуб Галифакс;ABS 2 мм по 4 сторонам;Фасад",
	}, "\n")
	if err := os.WriteFile(jsPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(csvPath, []byte(csvData), 0o600); err != nil {
		t.Fatal(err)
	}
	sum, err := InspectFile(jsPath)
	if err != nil {
		t.Fatalf("InspectFile(vanity.js) failed: %v", err)
	}
	if sum.Format != "bazis-script" {
		t.Fatalf("expected bazis-script, got %q", sum.Format)
	}
	if sum.Furniture == nil {
		t.Fatalf("expected Furniture metadata")
	}
	if sum.Furniture.PanelCount != 4 {
		t.Fatalf("expected 4 panels in vanity.js, got %d", sum.Furniture.PanelCount)
	}
	if sum.Furniture.CompanionCutlist != "vanity.csv" {
		t.Fatalf("expected companion vanity.csv, got %q (companions=%v)", sum.Furniture.CompanionCutlist, sum.Companions)
	}
	if sum.Furniture.TotalAreaM2 <= 1.0 || sum.Furniture.TotalEdgeBandingM <= 7.0 {
		t.Fatalf("unexpected furniture area/edge totals: area=%.3f m2 edge=%.2f m", sum.Furniture.TotalAreaM2, sum.Furniture.TotalEdgeBandingM)
	}
	if len(sum.Materials) < 2 {
		t.Fatalf("expected at least 2 decors (Белая P3 & Дуб), got %+v", sum.Materials)
	}
	foundOak := false
	for _, m := range sum.Materials {
		if strings.Contains(m.Name, "Дуб") && m.Textured {
			foundOak = true
		}
	}
	if !foundOak {
		t.Fatalf("expected textured Oak decor from vanity.csv, got %+v", sum.Materials)
	}
}

func TestInspectStandaloneCutlistCSVAndBazisXML(t *testing.T) {
	dir := t.TempDir()
	csvPath := filepath.Join(dir, "cabinet.csv")
	csvData := "Деталь;А мм;Б мм;Количество;Толщина мм;Декор;Кромление;Примечание\n" +
		"Боковина;720;500;2;16;Белая P3;ABS 1 мм по 4 сторонам;Корпус\n" +
		"Фасад;716;446;1;18;Дуб Галифакс;ABS 2 мм по 4 сторонам;Фасад\n"
	if err := os.WriteFile(csvPath, []byte(csvData), 0o600); err != nil {
		t.Fatal(err)
	}
	sum, err := InspectFile(csvPath)
	if err != nil {
		t.Fatalf("InspectFile(csv) failed: %v", err)
	}
	if sum.Furniture == nil || sum.Furniture.PanelCount != 3 || len(sum.Materials) != 2 {
		t.Fatalf("unexpected CSV summary: %+v", sum.Furniture)
	}

	badCSV := filepath.Join(dir, "metrics.csv")
	if err := os.WriteFile(badCSV, []byte("timestamp,cpu,mem\n1,12,44\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InspectFile(badCSV); err == nil {
		t.Fatalf("expected non-furniture CSV to be rejected")
	}

	xmlPath := filepath.Join(dir, "wardrobe.bxml")
	xmlData := strings.Join([]string{
		"<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
		"<Проект Наименование=\"Шкаф-купе\">",
		"  <Блок Наименование=\"Корпус\">",
		"    <Панель Наименование=\"Стойка левая\" Длина=\"2200\" Ширина=\"600\" Толщина=\"16\" Количество=\"2\" Материал=\"Дуб Сонома\" Кромка=\"PVC 2 мм по 2 сторонам\"/>",
		"    <Панель Наименование=\"Полка\" Длина=\"868\" Ширина=\"550\" Толщина=\"16\" Количество=\"4\" Материал=\"Белая ЛДСП\" Кромка=\"PVC 0.4 мм по 1 стороне\"/>",
		"  </Блок>",
		"  <Фурнитура Наименование=\"Петля Blum Clip Top\" Количество=\"8\"/>",
		"</Проект>",
	}, "\n")
	if err := os.WriteFile(xmlPath, []byte(xmlData), 0o600); err != nil {
		t.Fatal(err)
	}
	xsum, err := InspectFile(xmlPath)
	if err != nil {
		t.Fatalf("InspectFile(bxml) failed: %v", err)
	}
	if xsum.Furniture == nil || xsum.Furniture.PanelCount != 6 || len(xsum.Furniture.Hardware) != 1 {
		t.Fatalf("unexpected XML summary: %+v", xsum.Furniture)
	}
}

func TestInspectBazisBinaryDiagnostic(t *testing.T) {
	dir := t.TempDir()
	b3d := filepath.Join(dir, "kitchen.b3d")
	if err := os.WriteFile(b3d, []byte("B3D-ENCRYPTED"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := InspectFile(b3d)
	if err == nil || !strings.Contains(err.Error(), "Bazis-Mebelshchik") {
		t.Fatalf("expected actionable Bazis binary diagnostic, got: %v", err)
	}
}

func TestInspectRich3MFAndStandaloneGcodeAndDXF(t *testing.T) {
	dir := t.TempDir()
	threeMf := filepath.Join(dir, "sliced-a1mini.3mf")
	f, err := os.Create(threeMf)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	writeEntry := func(name, content string) {
		w, werr := zw.Create(name)
		if werr != nil {
			t.Fatal(werr)
		}
		if _, werr = w.Write([]byte(content)); werr != nil {
			t.Fatal(werr)
		}
	}
	writeEntry("3D/3dmodel.model", `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="20" y="0" z="0"/><vertex x="0" y="20" z="0"/><vertex x="0" y="0" z="10"/></vertices><triangles><triangle v1="0" v2="1" v3="2"/><triangle v1="0" v2="1" v3="3"/></triangles></mesh></object></resources><build><item objectid="1"/></build></model>`)
	writeEntry("Metadata/slice_info.config", `<config><plate><metadata key="index" value="1"/><metadata key="prediction" value="2400"/><metadata key="weight" value="20.3"/><filament id="1" type="PETG" color="#22262C" used_m="6.59" used_g="20.3"/></plate></config>`)
	writeEntry("Metadata/project_settings.config", `{"printer_model":"Bambu Lab A1 mini","curr_bed_type":"Textured PEI Plate","printable_area":["0x0","180x0","180x180","0x180"],"printable_height":"180","nozzle_temperature":["240"],"textured_plate_temp":["70"],"layer_height":"0.2","sparse_infill_density":"15%"}`)
	writeEntry("Metadata/plate_1.gcode", "; total layer number: 50\n; total filament length [mm] : 6590\n; total filament volume [cm^3] : 15800\n; total filament weight [g] : 20.3\nG90\n; CHANGE_LAYER\n; FEATURE: Outer wall\nG0 X10 Y10 Z0.2\nG1 X30 Y10 E1.2\n")
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	sum, err := InspectFile(threeMf)
	if err != nil {
		t.Fatalf("InspectFile(3mf) failed: %v", err)
	}
	if sum.ThreeMF == nil {
		t.Fatalf("expected ThreeMF metadata")
	}
	if !strings.Contains(sum.ThreeMF.BedType, "Textured PEI") {
		t.Fatalf("expected Textured PEI bedType, got %q", sum.ThreeMF.BedType)
	}
	if sum.ThreeMF.BedSizeMm == nil || sum.ThreeMF.BedSizeMm[0] != 180 {
		t.Fatalf("expected 180mm A1 mini bedSizeMm, got %+v", sum.ThreeMF.BedSizeMm)
	}
	if sum.ThreeMF.NozzleTempC != 240 || sum.ThreeMF.BedTempC != 70 {
		t.Fatalf("expected 240/70 C temps, got nozzle=%.0f bed=%.0f", sum.ThreeMF.NozzleTempC, sum.ThreeMF.BedTempC)
	}
	if !sum.ThreeMF.HasGcode || len(sum.ThreeMF.GcodeEntries) == 0 {
		t.Fatalf("expected embedded G-code detection")
	}
	if sum.ThreeMF.TotalFilamentM < 6.0 || sum.ThreeMF.TotalFilamentCm3 < 10.0 {
		t.Fatalf("expected filament consumption stats, got m=%.2f cm3=%.2f", sum.ThreeMF.TotalFilamentM, sum.ThreeMF.TotalFilamentCm3)
	}

	gcPath := filepath.Join(dir, "test.gcode")
	gc := strings.Join([]string{
		"; BambuStudio 02.09",
		"; total estimated time: 1h 12m 30s",
		"; total layer number: 2",
		"; printer_model = Bambu Lab A1 mini",
		"; curr_bed_type = Textured PEI Plate",
		"; printable_area = 0x0,180x0,180x180,0x180",
		"; printable_height = 180",
		"; filament_type = PETG",
		"; filament_colour = #22262C",
		"; total filament length [mm] : 2500",
		"; total filament volume [cm^3] : 6013.2",
		"; total filament weight [g] : 7.65",
		"G90", "M83", "M104 S240", "M140 S70",
		"; CHANGE_LAYER", "; FEATURE: Outer wall",
		"G0 X10 Y10 Z0.2", "G1 X50 Y10 E1.2", "G1 X50 Y50 E1.2",
		"; CHANGE_LAYER", "; FEATURE: Sparse infill",
		"G0 X12 Y12 Z0.4", "G1 X48 Y48 E0.9",
	}, "\n")
	if err := os.WriteFile(gcPath, []byte(gc), 0o600); err != nil {
		t.Fatal(err)
	}
	gsum, err := InspectFile(gcPath)
	if err != nil {
		t.Fatalf("InspectFile(gcode) failed: %v", err)
	}
	if gsum.Print == nil || gsum.Print.LayerCount != 2 || gsum.Print.EstimatedWeightG != 7.65 || gsum.Print.TotalFilamentCm3 > 10 {
		t.Fatalf("unexpected gcode print summary: %+v", gsum.Print)
	}

	dxfPath := filepath.Join(dir, "plan.dxf")
	dxf := strings.Join([]string{
		"0", "SECTION", "2", "HEADER", "9", "$INSUNITS", "70", "4", "0", "ENDSEC",
		"0", "SECTION", "2", "ENTITIES",
		"0", "LINE", "8", "Walls", "10", "0", "20", "0", "30", "0", "11", "1000", "21", "500", "31", "0",
		"0", "ENDSEC", "0", "EOF",
	}, "\n")
	if err := os.WriteFile(dxfPath, []byte(dxf), 0o600); err != nil {
		t.Fatal(err)
	}
	dsum, err := InspectFile(dxfPath)
	if err != nil {
		t.Fatalf("InspectFile(dxf) failed: %v", err)
	}
	if dsum.DimensionsMm == nil || dsum.DimensionsMm[0] != 1000 || len(dsum.Parts) != 1 {
		t.Fatalf("unexpected dxf summary: %+v", dsum)
	}
}
