package formats

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
)

type GcodeFeatureStat struct {
	Name        string  `json:"name"`
	Segments    int     `json:"segments"`
	ExtrusionMm float64 `json:"extrusionMm,omitempty"`
}

type PrintMetadata struct {
	Slicer             string             `json:"slicer,omitempty"`
	PrinterModel       string             `json:"printerModel,omitempty"`
	BedType            string             `json:"bedType,omitempty"`
	BedSizeMm          *[3]float64        `json:"bedSizeMm,omitempty"`
	NozzleDiameterMm   float64            `json:"nozzleDiameterMm,omitempty"`
	NozzleTempC        float64            `json:"nozzleTempC,omitempty"`
	NozzleTempInitialC float64            `json:"nozzleTempInitialC,omitempty"`
	BedTempC           float64            `json:"bedTempC,omitempty"`
	BedTempInitialC    float64            `json:"bedTempInitialC,omitempty"`
	LayerCount         int                `json:"layerCount,omitempty"`
	LayerHeightMm      float64            `json:"layerHeightMm,omitempty"`
	FirstLayerHeightMm float64            `json:"firstLayerHeightMm,omitempty"`
	InfillDensity      string             `json:"infillDensity,omitempty"`
	InfillPattern      string             `json:"infillPattern,omitempty"`
	WallLoops          int                `json:"wallLoops,omitempty"`
	TopShellLayers     int                `json:"topShellLayers,omitempty"`
	BottomShellLayers  int                `json:"bottomShellLayers,omitempty"`
	SupportEnabled     bool               `json:"supportEnabled,omitempty"`
	SupportType        string             `json:"supportType,omitempty"`
	BrimType           string             `json:"brimType,omitempty"`
	BrimWidthMm        float64            `json:"brimWidthMm,omitempty"`
	EstimatedTimeSec   int                `json:"estimatedTimeSec,omitempty"`
	EstimatedWeightG   float64            `json:"estimatedWeightG,omitempty"`
	TotalFilamentM     float64            `json:"totalFilamentMeters,omitempty"`
	TotalFilamentCm3   float64            `json:"totalFilamentCm3,omitempty"`
	Filaments          []FilamentInfo     `json:"filaments,omitempty"`
	Features           []GcodeFeatureStat `json:"features,omitempty"`
}

func parseDurationComment(raw string) int {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0
	}
	if sec, err := strconv.Atoi(s); err == nil && sec > 0 {
		return sec
	}
	total := 0
	for _, tok := range strings.Fields(strings.ReplaceAll(s, ",", " ")) {
		l := len(tok)
		if l < 2 {
			continue
		}
		unit := tok[l-1]
		val, err := strconv.Atoi(tok[:l-1])
		if err != nil || val < 0 {
			continue
		}
		switch unit {
		case 'd', 'D':
			total += val * 86400
		case 'h', 'H':
			total += val * 3600
		case 'm', 'M':
			total += val * 60
		case 's', 'S':
			total += val
		}
	}
	return total
}

func splitCommentList(raw string) []string {
	sep := ","
	if strings.Contains(raw, ";") && !strings.Contains(raw, ",") {
		sep = ";"
	}
	parts := strings.Split(raw, sep)
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.Trim(strings.TrimSpace(p), "\"'")
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func normalizeBedType(raw string) string {
	s := strings.Trim(strings.TrimSpace(raw), "\"'")
	switch strings.ToLower(s) {
	case "textured_plate", "textured pei plate":
		return "Textured PEI Plate"
	case "hot_plate", "high temp plate", "smooth pei plate", "smooth pei plate / high temp plate":
		return "Smooth PEI / High Temp Plate"
	case "cool_plate", "cool plate":
		return "Cool Plate"
	case "eng_plate", "engineering plate":
		return "Engineering Plate"
	case "supertack_plate", "cool plate supertack":
		return "Cool Plate SuperTack"
	default:
		return s
	}
}

func inspectGcode(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return inspectGcodeReader(f, s)
}

func inspectGcodeReader(r io.Reader, s *Summary) error {

	meta := &PrintMetadata{}
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)

	curX, curY, curZ, curE := 0.0, 0.0, 0.0, 0.0
	relXYZ := false
	relE := false
	minB := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	maxB := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	hasExtrusion := false
	curFeature := "Default"
	featureSegs := make(map[string]int)
	featureExt := make(map[string]float64)
	totalSegments := 0
	totalExtrudeMm := 0.0
	layerChanges := 0
	var filTypes, filColors []string
	var filGrams, filMeters, filCm3 []float64
	validGcodeCommands := 0

	parseFloats := func(raw string) []float64 {
		var out []float64
		for _, tok := range splitCommentList(raw) {
			if v, err := strconv.ParseFloat(strings.TrimSuffix(tok, "%"), 64); err == nil && isFinite(v) {
				out = append(out, v)
			}
		}
		return out
	}

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, ";") {
			c := strings.TrimSpace(strings.TrimPrefix(line, ";"))
			low := strings.ToLower(c)
			if strings.HasPrefix(c, "FEATURE:") {
				curFeature = strings.TrimSpace(strings.TrimPrefix(c, "FEATURE:"))
				continue
			}
			if strings.HasPrefix(c, "TYPE:") {
				curFeature = strings.TrimSpace(strings.TrimPrefix(c, "TYPE:"))
				continue
			}
			if strings.HasPrefix(c, "LAYER_CHANGE") || strings.HasPrefix(c, "LAYER:") || strings.HasPrefix(c, "CHANGE_LAYER") {
				layerChanges++
				continue
			}
			if meta.Slicer == "" && (strings.Contains(low, "bambustudio") || strings.Contains(low, "orcaslicer") || strings.Contains(low, "prusaslicer") || strings.Contains(low, "cura")) {
				meta.Slicer = c
			}
			var key, val string
			if eq := strings.Index(c, "="); eq > 0 {
				key = strings.ToLower(strings.TrimSpace(c[:eq]))
				val = strings.TrimSpace(c[eq+1:])
			} else if col := strings.Index(c, ":"); col > 0 {
				key = strings.ToLower(strings.TrimSpace(c[:col]))
				val = strings.TrimSpace(c[col+1:])
			}
			switch key {
			case "total layer number", "layer_count":
				if fs := strings.Fields(val); len(fs) > 0 {
					if n, err := strconv.Atoi(fs[0]); err == nil && n > 0 {
						meta.LayerCount = n
					}
				}
			case "total estimated time", "estimated printing time (normal mode)", "model printing time":
				if sec := parseDurationComment(val); sec > 0 && meta.EstimatedTimeSec == 0 {
					meta.EstimatedTimeSec = sec
				}
			case "printer_model", "printer_settings_id":
				if meta.PrinterModel == "" && val != "" {
					meta.PrinterModel = strings.Trim(val, "\"")
				}
			case "curr_bed_type", "bed_type":
				if val != "" {
					meta.BedType = normalizeBedType(val)
				}
			case "nozzle_diameter":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.NozzleDiameterMm = fs[0]
				}
			case "layer_height":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.LayerHeightMm = fs[0]
				}
			case "initial_layer_print_height", "first_layer_height":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.FirstLayerHeightMm = fs[0]
				}
			case "sparse_infill_density", "fill_density":
				if val != "" {
					meta.InfillDensity = val
				}
			case "sparse_infill_pattern", "fill_pattern":
				if val != "" {
					meta.InfillPattern = val
				}
			case "wall_loops", "perimeters":
				if n, err := strconv.Atoi(strings.TrimSpace(val)); err == nil && n > 0 {
					meta.WallLoops = n
				}
			case "top_shell_layers", "top_solid_layers":
				if n, err := strconv.Atoi(strings.TrimSpace(val)); err == nil && n >= 0 {
					meta.TopShellLayers = n
				}
			case "bottom_shell_layers", "bottom_solid_layers":
				if n, err := strconv.Atoi(strings.TrimSpace(val)); err == nil && n >= 0 {
					meta.BottomShellLayers = n
				}
			case "enable_support", "support_material":
				meta.SupportEnabled = val == "1" || strings.EqualFold(val, "true")
			case "support_type":
				meta.SupportType = val
			case "brim_type":
				meta.BrimType = val
			case "brim_width":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.BrimWidthMm = fs[0]
				}
			case "nozzle_temperature":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.NozzleTempC = fs[0]
				}
			case "nozzle_temperature_initial_layer":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 {
					meta.NozzleTempInitialC = fs[0]
				}
			case "bed_temperature", "textured_plate_temp", "hot_plate_temp":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 && meta.BedTempC == 0 {
					meta.BedTempC = fs[0]
				}
			case "bed_temperature_initial_layer", "textured_plate_temp_initial_layer", "hot_plate_temp_initial_layer":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 && meta.BedTempInitialC == 0 {
					meta.BedTempInitialC = fs[0]
				}
			case "filament_type":
				filTypes = splitCommentList(val)
			case "filament_colour", "extruder_colour":
				if len(filColors) == 0 {
					filColors = splitCommentList(val)
				}
			case "filament used [g]", "total filament weight [g]":
				filGrams = parseFloats(val)
			case "filament used [m]", "total filament length [m]":
				filMeters = parseFloats(val)
			case "filament used [mm]", "total filament length [mm]":
				mm := parseFloats(val)
				for _, v := range mm {
					filMeters = append(filMeters, round2(v/1000.0))
				}
			case "filament used [cm3]", "total filament volume [cm3]", "total filament volume [cm^3]":
				filCm3 = parseFloats(val)
			case "printable_area":
				if bed := parsePrintableArea(splitCommentList(val)); bed != nil {
					if meta.BedSizeMm == nil {
						meta.BedSizeMm = &[3]float64{bed[0], bed[1], 180}
					} else {
						meta.BedSizeMm[0], meta.BedSizeMm[1] = bed[0], bed[1]
					}
				}
			case "printable_height":
				if fs := parseFloats(val); len(fs) > 0 && fs[0] > 0 && fs[0] <= maxBedExtentMm {
					if meta.BedSizeMm == nil {
						meta.BedSizeMm = &[3]float64{220, 220, fs[0]}
					} else {
						meta.BedSizeMm[2] = fs[0]
					}
				}
			}
			continue
		}

		if idx := strings.IndexByte(line, ';'); idx >= 0 {
			line = strings.TrimSpace(line[:idx])
		}
		if line == "" {
			continue
		}
		line = expandCompactedGcodeLine(line)
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		cmd := strings.ToUpper(fields[0])
		switch cmd {
		case "G90":
			relXYZ = false
			validGcodeCommands++
		case "G91":
			relXYZ = true
			validGcodeCommands++
		case "M82":
			relE = false
			validGcodeCommands++
		case "M83":
			relE = true
			validGcodeCommands++
		case "G92":
			validGcodeCommands++
			for _, tok := range fields[1:] {
				if len(tok) < 2 {
					continue
				}
				v, err := strconv.ParseFloat(tok[1:], 64)
				if err != nil || !isFinite(v) {
					continue
				}
				switch tok[0] {
				case 'E', 'e':
					curE = v
				case 'X', 'x':
					curX = v
				case 'Y', 'y':
					curY = v
				case 'Z', 'z':
					curZ = v
				}
			}
		case "M104", "M109":
			validGcodeCommands++
			for _, tok := range fields[1:] {
				if len(tok) > 1 && (tok[0] == 'S' || tok[0] == 's') {
					if v, err := strconv.ParseFloat(tok[1:], 64); err == nil && v > 0 && isFinite(v) {
						if meta.NozzleTempInitialC == 0 {
							meta.NozzleTempInitialC = v
						}
						if meta.NozzleTempC == 0 {
							meta.NozzleTempC = v
						}
					}
				}
			}
		case "M140", "M190":
			validGcodeCommands++
			for _, tok := range fields[1:] {
				if len(tok) > 1 && (tok[0] == 'S' || tok[0] == 's') {
					if v, err := strconv.ParseFloat(tok[1:], 64); err == nil && v > 0 && isFinite(v) {
						if meta.BedTempInitialC == 0 {
							meta.BedTempInitialC = v
						}
						if meta.BedTempC == 0 {
							meta.BedTempC = v
						}
					}
				}
			}
		case "G0", "G1", "G2", "G3":
			validGcodeCommands++
			nx, ny, nz := curX, curY, curZ
			hasMove := false
			deltaE := 0.0
			for _, tok := range fields[1:] {
				if len(tok) < 2 {
					continue
				}
				v, err := strconv.ParseFloat(tok[1:], 64)
				if err != nil || !isFinite(v) {
					continue
				}
				switch tok[0] {
				case 'X', 'x':
					if relXYZ {
						nx = curX + v
					} else {
						nx = v
					}
					hasMove = true
				case 'Y', 'y':
					if relXYZ {
						ny = curY + v
					} else {
						ny = v
					}
					hasMove = true
				case 'Z', 'z':
					if relXYZ {
						nz = curZ + v
					} else {
						nz = v
					}
					hasMove = true
				case 'E', 'e':
					if relE {
						deltaE = v
						curE += v
					} else {
						deltaE = v - curE
						curE = v
					}
				}
			}
			if hasMove && deltaE > 0 && (cmd == "G1" || cmd == "G2" || cmd == "G3") {
				hasExtrusion = true
				totalSegments++
				totalExtrudeMm += deltaE
				featureSegs[curFeature]++
				featureExt[curFeature] += deltaE
				for _, pt := range [][3]float64{{curX, curY, curZ}, {nx, ny, nz}} {
					for a := 0; a < 3; a++ {
						if pt[a] < minB[a] {
							minB[a] = pt[a]
						}
						if pt[a] > maxB[a] {
							maxB[a] = pt[a]
						}
					}
				}
			}
			curX, curY, curZ = nx, ny, nz
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if validGcodeCommands == 0 {
		return errors.New("file does not contain valid G-code commands")
	}
	if meta.LayerCount == 0 && layerChanges > 0 {
		meta.LayerCount = layerChanges
	}

	nFil := len(filTypes)
	if len(filColors) > nFil {
		nFil = len(filColors)
	}
	if len(filGrams) > nFil {
		nFil = len(filGrams)
	}
	if len(filMeters) > nFil {
		nFil = len(filMeters)
	}
	if len(filCm3) > nFil {
		nFil = len(filCm3)
	}
	if nFil == 0 && totalExtrudeMm > 0 {
		nFil = 1
	}
	for i := 0; i < nFil; i++ {
		fi := FilamentInfo{ID: i + 1, Type: "PLA", Color: "#E57A1F"}
		if i < len(filTypes) && filTypes[i] != "" {
			fi.Type = filTypes[i]
		}
		if i < len(filColors) && filColors[i] != "" {
			fi.Color = filColors[i]
		}
		if i < len(filGrams) {
			fi.UsedG = round2(filGrams[i])
		}
		if i < len(filMeters) {
			fi.UsedM = round2(filMeters[i])
		}
		if i < len(filCm3) {
			fi.UsedCm3 = round2(filCm3[i])
		}
		if fi.UsedM == 0 && i == 0 && totalExtrudeMm > 0 {
			fi.UsedM = round2(totalExtrudeMm / 1000.0)
		}
		if fi.UsedM > 0 && fi.UsedCm3 > fi.UsedM*100.0 {
			fi.UsedCm3 = round2(fi.UsedCm3 / 1000.0)
		}
		if fi.UsedCm3 == 0 && fi.UsedM > 0 {
			fi.UsedCm3 = round2(fi.UsedM * 100.0 * math.Pi * 0.0875 * 0.0875)
		}
		if fi.UsedG == 0 && fi.UsedCm3 > 0 {
			dens := materialDensities[strings.ToUpper(fi.Type)]
			if dens == 0 {
				dens = 1.24
			}
			fi.UsedG = round2(fi.UsedCm3 * dens)
		}
		meta.Filaments = append(meta.Filaments, fi)
		meta.EstimatedWeightG = round2(meta.EstimatedWeightG + fi.UsedG)
		meta.TotalFilamentM = round2(meta.TotalFilamentM + fi.UsedM)
		meta.TotalFilamentCm3 = round2(meta.TotalFilamentCm3 + fi.UsedCm3)
	}

	for name, segs := range featureSegs {
		meta.Features = append(meta.Features, GcodeFeatureStat{
			Name:        name,
			Segments:    segs,
			ExtrusionMm: round2(featureExt[name]),
		})
	}

	if hasExtrusion {
		bbox := [6]float64{round3(minB[0]), round3(minB[1]), round3(minB[2]), round3(maxB[0]), round3(maxB[1]), round3(maxB[2])}
		dims := [3]float64{round2(maxB[0] - minB[0]), round2(maxB[1] - minB[1]), round2(maxB[2] - minB[2])}
		s.BBox = &bbox
		s.DimensionsMm = &dims
	}
	s.Vertices = totalSegments * 2
	s.Print = meta
	s.Manifold = &ManifoldReport{Status: "not_applicable", Checked: false, Reason: fmt.Sprintf("Sliced G-code toolpath (%d layers, %d segments).", meta.LayerCount, totalSegments)}
	return nil
}

func parsePrintableArea(entries []string) *[2]float64 {
	minX, minY := math.Inf(1), math.Inf(1)
	maxX, maxY := math.Inf(-1), math.Inf(-1)
	count := 0
	for _, e := range entries {
		parts := strings.Split(strings.ToLower(strings.TrimSpace(e)), "x")
		if len(parts) != 2 {
			continue
		}
		x, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		y, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
		if err1 != nil || err2 != nil || !isFinite(x) || !isFinite(y) {
			continue
		}
		if x < minX {
			minX = x
		}
		if x > maxX {
			maxX = x
		}
		if y < minY {
			minY = y
		}
		if y > maxY {
			maxY = y
		}
		count++
	}
	if count < 2 || maxX <= minX || maxY <= minY {
		return nil
	}
	dx := round2(maxX - minX)
	dy := round2(maxY - minY)
	if dx <= 0 || dy <= 0 || dx > maxBedExtentMm || dy > maxBedExtentMm {
		return nil
	}
	return &[2]float64{dx, dy}
}
