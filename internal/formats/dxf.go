package formats

import (
	"bufio"
	"errors"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

func dxfUnitScaleToMm(code int) float64 {
	switch code {
	case 1:
		return 25.4
	case 2:
		return 304.8
	case 4:
		return 1.0
	case 5:
		return 10.0
	case 6:
		return 1000.0
	default:
		return 1.0
	}
}

func inspectDXF(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 2*1024*1024)

	readPair := func() (int, string, bool) {
		if !scanner.Scan() {
			return 0, "", false
		}
		codeStr := strings.TrimSpace(scanner.Text())
		if !scanner.Scan() {
			return 0, "", false
		}
		val := strings.TrimSpace(scanner.Text())
		code, err := strconv.Atoi(codeStr)
		if err != nil {
			return -1, val, true
		}
		return code, val, true
	}

	section := ""
	insUnits := 4
	lastVar := ""
	inEntities := false
	curEntity := ""
	curLayer := "0"
	layerCounts := make(map[string]int)
	entityCount := 0
	faceCount := 0
	pointCount := 0
	minB := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	maxB := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	hasPts := false
	curX, curY, curZ := 0.0, 0.0, 0.0
	hasX, hasY := false, false

	recordPt := func(x, y, z float64) {
		if !isFinite(x) || !isFinite(y) || !isFinite(z) {
			return
		}
		hasPts = true
		pointCount++
		if x < minB[0] {
			minB[0] = x
		}
		if x > maxB[0] {
			maxB[0] = x
		}
		if y < minB[1] {
			minB[1] = y
		}
		if y > maxB[1] {
			maxB[1] = y
		}
		if z < minB[2] {
			minB[2] = z
		}
		if z > maxB[2] {
			maxB[2] = z
		}
	}

	flushPt := func() {
		if hasX && hasY {
			recordPt(curX, curY, curZ)
			hasX, hasY = false, false
			curZ = 0
		}
	}

	for {
		code, val, ok := readPair()
		if !ok {
			break
		}
		if code == 0 {
			flushPt()
			switch val {
			case "SECTION":
				c2, v2, ok2 := readPair()
				if ok2 && c2 == 2 {
					section = strings.ToUpper(v2)
					inEntities = section == "ENTITIES"
				}
			case "ENDSEC":
				inEntities = false
				section = ""
				curEntity = ""
			default:
				if inEntities {
					curEntity = strings.ToUpper(val)
					curLayer = "0"
					if curEntity != "VERTEX" && curEntity != "SEQEND" {
						entityCount++
					}
					if curEntity == "3DFACE" || curEntity == "SOLID" {
						faceCount += 2
					}
				}
			}
			continue
		}
		if section == "HEADER" {
			if code == 9 {
				lastVar = strings.ToUpper(val)
			} else if lastVar == "$INSUNITS" && code == 70 {
				if u, err := strconv.Atoi(val); err == nil {
					insUnits = u
				}
			}
			continue
		}
		if !inEntities || curEntity == "" {
			continue
		}
		if code == 8 && val != "" {
			curLayer = val
			layerCounts[curLayer]++
			continue
		}
		if curEntity == "TEXT" || curEntity == "MTEXT" {
			continue
		}
		switch code {
		case 10, 11, 12, 13:
			flushPt()
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				curX = v
				hasX = true
			}
		case 20, 21, 22, 23:
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				curY = v
				hasY = true
			}
		case 30, 31, 32, 33:
			if v, err := strconv.ParseFloat(val, 64); err == nil {
				curZ = v
			}
		}
	}
	flushPt()
	if err := scanner.Err(); err != nil {
		return err
	}
	if entityCount == 0 {
		return errors.New("DXF file contains no drawable entities")
	}

	scale := dxfUnitScaleToMm(insUnits)
	if hasPts {
		bbox := [6]float64{round3(minB[0] * scale), round3(minB[1] * scale), round3(minB[2] * scale), round3(maxB[0] * scale), round3(maxB[1] * scale), round3(maxB[2] * scale)}
		dims := [3]float64{round2((maxB[0] - minB[0]) * scale), round2((maxB[1] - minB[1]) * scale), round2((maxB[2] - minB[2]) * scale)}
		s.BBox = &bbox
		s.DimensionsMm = &dims
	}
	s.Triangles = faceCount
	s.Vertices = pointCount
	layers := make([]string, 0, len(layerCounts))
	for name := range layerCounts {
		layers = append(layers, name)
	}
	sort.Strings(layers)
	for _, name := range layers {
		s.Parts = append(s.Parts, PartSummary{ID: "layer-" + name, Name: name, Triangles: layerCounts[name]})
	}
	s.Manifold = &ManifoldReport{Status: "not_applicable", Checked: false, Reason: "DXF CAD drawing / wireframe geometry."}
	return nil
}
