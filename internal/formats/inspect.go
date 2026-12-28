package formats

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const (
	maxDecompressed3MFBytes = 128 << 20
	maxSingle3MFEntryBytes  = 64 << 20
	max3MFEntries           = 1024
	max3MFDepth             = 12
	max3MFInstances         = 4096
	max3MFTriangles         = 2_000_000
	maxSTLTriangles         = 10_000_000
	maxManifoldTriangles    = 250_000
	maxInspectFileBytes     = 64 << 20
	MaxCompanionFileBytes   = 32 << 20
	MaxTotalCompanionBytes  = 64 << 20
	maxBedExtentMm          = 2000.0
	maxOBJMaterials         = 256
	maxMaterialNameBytes    = 256
	maxContainmentTriChecks = 5_000_000
	MaxCompanionsPerDoc     = 64
	maxGLTFNodeVisits       = 10_000
)

var FileEntrypointExtensions = []string{
	".stl", ".3mf", ".obj", ".glb", ".gltf", ".ply", ".step", ".stp", ".iges", ".igs",
	".gcode", ".gco", ".bgcode", ".amf", ".blend", ".usdz", ".usd", ".usda", ".usdc", ".abc", ".vrm",
	".brep", ".brp", ".3dm", ".dxf", ".dae", ".kmz", ".wrl", ".x3d", ".fbx", ".3ds", ".lwo",
	".off", ".vtk", ".vox", ".pcd", ".pts", ".bvh",
	".bscript", ".bxml", ".b3d", ".fr3d", ".f3d",
}

var SupportedExtensions = []string{
	".stl", ".3mf", ".obj", ".glb", ".gltf", ".ply", ".step", ".stp", ".iges", ".igs",
	".gcode", ".gco", ".g", ".bgcode", ".amf", ".blend", ".usdz", ".usd", ".usda", ".usdc", ".abc", ".vrm",
	".brep", ".brp", ".3dm", ".dxf", ".dae", ".kmz", ".wrl", ".x3d", ".fbx", ".3ds", ".lwo",
	".off", ".vtk", ".vox", ".pcd", ".pts", ".bvh",
	".bscript", ".js", ".bxml", ".xml", ".csv", ".b3d", ".fr3d", ".f3d",
}

var materialDensities = map[string]float64{
	"PLA":   1.24,
	"PETG":  1.27,
	"ABS":   1.04,
	"ASA":   1.07,
	"TPU":   1.21,
	"PA":    1.14,
	"PA-CF": 1.22,
	"PC":    1.20,
	"RESIN": 1.18,
}

type ManifoldReport struct {
	Status           string `json:"status"`
	Checked          bool   `json:"checked"`
	Watertight       *bool  `json:"watertight"`
	OpenEdges        *int   `json:"openEdges"`
	NonManifoldEdges *int   `json:"nonManifoldEdges"`
	InvertedWinding  *bool  `json:"invertedWinding"`
	Reason           string `json:"reason,omitempty"`
}

type PartSummary struct {
	ID         string      `json:"id"`
	Name       string      `json:"name"`
	Triangles  int         `json:"triangles"`
	Extruder   int         `json:"extruder,omitempty"`
	Color      string      `json:"color,omitempty"`
	PlateID    int         `json:"plateId,omitempty"`
	Dimensions *[3]float64 `json:"dimensionsMm,omitempty"`
	VolumeCm3  *float64    `json:"volumeCm3,omitempty"`
}

type PlateSummary struct {
	ID               int            `json:"id"`
	Name             string         `json:"name"`
	ObjectIDs        []string       `json:"objectIds"`
	PartIDs          []string       `json:"partIds,omitempty"`
	PrinterModel     string         `json:"printerModel,omitempty"`
	PrinterModelID   string         `json:"printerModelId,omitempty"`
	BedType          string         `json:"bedType,omitempty"`
	BedSizeMm        *[3]float64    `json:"bedSizeMm,omitempty"`
	NozzleDiameterMm float64        `json:"nozzleDiameterMm,omitempty"`
	EstimatedTimeSec int            `json:"estimatedTimeSec,omitempty"`
	EstimatedWeightG float64        `json:"estimatedWeightG,omitempty"`
	TotalFilamentM   float64        `json:"totalFilamentMeters,omitempty"`
	TotalFilamentCm3 float64        `json:"totalFilamentCm3,omitempty"`
	LayerCount       int            `json:"layerCount,omitempty"`
	LayerHeightMm    float64        `json:"layerHeightMm,omitempty"`
	SupportUsed      bool           `json:"supportUsed,omitempty"`
	HasGcode         bool           `json:"hasGcode,omitempty"`
	GcodeEntry       string         `json:"gcodeEntry,omitempty"`
	Filaments        []FilamentInfo `json:"filaments,omitempty"`
}

type FilamentInfo struct {
	ID            int     `json:"id"`
	Type          string  `json:"type"`
	Color         string  `json:"color"`
	Vendor        string  `json:"vendor,omitempty"`
	Profile       string  `json:"profile,omitempty"`
	DensityGcm3   float64 `json:"densityGcm3,omitempty"`
	CostPerKg     float64 `json:"costPerKg,omitempty"`
	UsedG         float64 `json:"usedGrams,omitempty"`
	UsedM         float64 `json:"usedMeters,omitempty"`
	UsedCm3       float64 `json:"usedCm3,omitempty"`
	EstimatedCost float64 `json:"estimatedCost,omitempty"`
	NozzleTempC   float64 `json:"nozzleTempC,omitempty"`
	BedTempC      float64 `json:"bedTempC,omitempty"`
}

type ThreeMFMetadata struct {
	Application        string         `json:"application,omitempty"`
	PrinterModel       string         `json:"printerModel,omitempty"`
	PrinterModelID     string         `json:"printerModelId,omitempty"`
	PrintProfile       string         `json:"printProfile,omitempty"`
	BedType            string         `json:"bedType,omitempty"`
	BedSizeMm          *[3]float64    `json:"bedSizeMm,omitempty"`
	NozzleDiameterMm   float64        `json:"nozzleDiameterMm,omitempty"`
	NozzleTempC        float64        `json:"nozzleTempC,omitempty"`
	NozzleTempInitialC float64        `json:"nozzleTempInitialC,omitempty"`
	BedTempC           float64        `json:"bedTempC,omitempty"`
	BedTempInitialC    float64        `json:"bedTempInitialC,omitempty"`
	EstimatedTimeSec   int            `json:"estimatedTimeSec,omitempty"`
	EstimatedWeightG   float64        `json:"estimatedWeightG,omitempty"`
	TotalFilamentM     float64        `json:"totalFilamentMeters,omitempty"`
	TotalFilamentCm3   float64        `json:"totalFilamentCm3,omitempty"`
	EstimatedCost      float64        `json:"estimatedCost,omitempty"`
	LayerCount         int            `json:"layerCount,omitempty"`
	LayerHeightMm      float64        `json:"layerHeightMm,omitempty"`
	FirstLayerHeightMm float64        `json:"firstLayerHeightMm,omitempty"`
	InfillDensity      string         `json:"infillDensity,omitempty"`
	InfillPattern      string         `json:"infillPattern,omitempty"`
	WallLoops          int            `json:"wallLoops,omitempty"`
	TopShellLayers     int            `json:"topShellLayers,omitempty"`
	BottomShellLayers  int            `json:"bottomShellLayers,omitempty"`
	SupportEnabled     bool           `json:"supportEnabled,omitempty"`
	SupportType        string         `json:"supportType,omitempty"`
	BrimType           string         `json:"brimType,omitempty"`
	BrimWidthMm        float64        `json:"brimWidthMm,omitempty"`
	HasGcode           bool           `json:"hasGcode,omitempty"`
	GcodeEntries       []string       `json:"gcodeEntries,omitempty"`
	Plates             []PlateSummary `json:"plates,omitempty"`
	Filaments          []FilamentInfo `json:"filaments,omitempty"`
}

type CADMetadata struct {
	Schema       string   `json:"schema,omitempty"`
	ProductNames []string `json:"productNames,omitempty"`
	SolidCount   int      `json:"solidCount,omitempty"`
	Provisional  bool     `json:"provisional,omitempty"`
}

type VerifiedCompanion struct {
	RelPath   string
	AbsPath   string
	Dev       uint64
	Ino       uint64
	Size      int64
	ModTimeNs int64
}

type Summary struct {
	Format             string              `json:"format"`
	FileName           string              `json:"fileName"`
	ByteCount          int64               `json:"byteCount"`
	Triangles          int                 `json:"triangles"`
	Vertices           int                 `json:"vertices"`
	BBox               *[6]float64         `json:"bbox,omitempty"`
	DimensionsMm       *[3]float64         `json:"dimensionsMm,omitempty"`
	VolumeCm3          *float64            `json:"volumeCm3,omitempty"`
	SurfaceAreaCm2     *float64            `json:"surfaceAreaCm2,omitempty"`
	EstimatedMassG     map[string]float64  `json:"estimatedMassG,omitempty"`
	Manifold           *ManifoldReport     `json:"manifold,omitempty"`
	Parts              []PartSummary       `json:"parts,omitempty"`
	Materials          []MaterialSummary   `json:"materials,omitempty"`
	ThreeMF            *ThreeMFMetadata    `json:"threeMf,omitempty"`
	Print              *PrintMetadata      `json:"print,omitempty"`
	Furniture          *FurnitureMetadata  `json:"furniture,omitempty"`
	CAD                *CADMetadata        `json:"cad,omitempty"`
	Companions         []string            `json:"-"`
	VerifiedCompanions []VerifiedCompanion `json:"-"`
	StreamFormat       string              `json:"-"`
	StreamBytes        []byte              `json:"-"`
	PointCloud         bool                `json:"pointCloud,omitempty"`
	HasVertexColors    bool                `json:"hasVertexColors,omitempty"`
	Animations         int                 `json:"animations,omitempty"`
	Provisional        bool                `json:"provisional,omitempty"`
}

const (
	maxPublicParts       = 256
	maxPublicMaterials   = 64
	maxPublicListEntries = 64
	maxPublicFilaments   = 32
	maxPublicLabelRunes  = 120
)

func SanitizeModelText(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	if maxRunes <= 0 {
		maxRunes = maxPublicLabelRunes
	}
	var b strings.Builder
	b.Grow(min(len(raw), maxRunes))
	count := 0
	lastSpace := true
	for _, r := range raw {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) ||
			r == 0x00ad || r == 0x034f || r == 0x061c || r == 0x180e ||
			(r >= 0x200b && r <= 0x200f) || (r >= 0x202a && r <= 0x202e) ||
			(r >= 0x2060 && r <= 0x206f) || r == 0xfeff {
			if !lastSpace {
				if count >= maxRunes {
					break
				}
				b.WriteByte(' ')
				count++
				lastSpace = true
			}
			continue
		}
		if r == ' ' || r == '\t' {
			if lastSpace {
				continue
			}
			if count >= maxRunes {
				break
			}
			b.WriteByte(' ')
			count++
			lastSpace = true
			continue
		}
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
		lastSpace = false
	}
	return strings.TrimSpace(b.String())
}

func (s *Summary) ToPublic() *Summary {
	if s == nil {
		return nil
	}
	pub := &Summary{
		Format:          s.Format,
		FileName:        SanitizeModelText(s.FileName, maxPublicLabelRunes),
		ByteCount:       s.ByteCount,
		Triangles:       s.Triangles,
		Vertices:        s.Vertices,
		PointCloud:      s.PointCloud,
		HasVertexColors: s.HasVertexColors,
		Animations:      s.Animations,
		Provisional:     s.Provisional,
	}
	if s.BBox != nil {
		b := *s.BBox
		pub.BBox = &b
	}
	if s.DimensionsMm != nil {
		d := *s.DimensionsMm
		pub.DimensionsMm = &d
	}
	if s.VolumeCm3 != nil {
		v := *s.VolumeCm3
		pub.VolumeCm3 = &v
	}
	if s.SurfaceAreaCm2 != nil {
		a := *s.SurfaceAreaCm2
		pub.SurfaceAreaCm2 = &a
	}
	if len(s.EstimatedMassG) > 0 {
		pub.EstimatedMassG = make(map[string]float64, len(s.EstimatedMassG))
		for k, v := range s.EstimatedMassG {
			pub.EstimatedMassG[k] = v
		}
	}
	if s.Manifold != nil {
		m := *s.Manifold
		if s.Manifold.Watertight != nil {
			v := *s.Manifold.Watertight
			m.Watertight = &v
		}
		if s.Manifold.OpenEdges != nil {
			v := *s.Manifold.OpenEdges
			m.OpenEdges = &v
		}
		if s.Manifold.NonManifoldEdges != nil {
			v := *s.Manifold.NonManifoldEdges
			m.NonManifoldEdges = &v
		}
		if s.Manifold.InvertedWinding != nil {
			v := *s.Manifold.InvertedWinding
			m.InvertedWinding = &v
		}
		pub.Manifold = &m
	}
	if len(s.Parts) > 0 {
		n := min(len(s.Parts), maxPublicParts)
		pub.Parts = make([]PartSummary, n)
		for i := 0; i < n; i++ {
			p := s.Parts[i]
			p.ID = SanitizeModelText(p.ID, 64)
			p.Name = SanitizeModelText(p.Name, maxPublicLabelRunes)
			p.Color = SanitizeModelText(p.Color, 32)
			if p.Dimensions != nil {
				d := *p.Dimensions
				p.Dimensions = &d
			}
			if p.VolumeCm3 != nil {
				v := *p.VolumeCm3
				p.VolumeCm3 = &v
			}
			pub.Parts[i] = p
		}
	}
	if len(s.Materials) > 0 {
		n := min(len(s.Materials), maxPublicMaterials)
		pub.Materials = make([]MaterialSummary, n)
		for i := 0; i < n; i++ {
			m := s.Materials[i]
			m.Name = SanitizeModelText(m.Name, maxPublicLabelRunes)
			m.Color = SanitizeModelText(m.Color, 32)
			pub.Materials[i] = m
		}
	}
	if s.ThreeMF != nil {
		tm := *s.ThreeMF
		tm.Application = SanitizeModelText(tm.Application, maxPublicLabelRunes)
		tm.PrinterModel = SanitizeModelText(tm.PrinterModel, maxPublicLabelRunes)
		tm.PrintProfile = SanitizeModelText(tm.PrintProfile, maxPublicLabelRunes)
		tm.BedType = SanitizeModelText(tm.BedType, 64)
		if len(tm.Plates) > maxPublicListEntries {
			tm.Plates = append([]PlateSummary(nil), tm.Plates[:maxPublicListEntries]...)
		} else if len(tm.Plates) > 0 {
			tm.Plates = append([]PlateSummary(nil), tm.Plates...)
		}
		for i := range tm.Plates {
			tm.Plates[i].Name = SanitizeModelText(tm.Plates[i].Name, maxPublicLabelRunes)
			tm.Plates[i].PrinterModel = SanitizeModelText(tm.Plates[i].PrinterModel, maxPublicLabelRunes)
			tm.Plates[i].BedType = SanitizeModelText(tm.Plates[i].BedType, 64)
		}
		if len(tm.Filaments) > maxPublicFilaments {
			tm.Filaments = append([]FilamentInfo(nil), tm.Filaments[:maxPublicFilaments]...)
		} else if len(tm.Filaments) > 0 {
			tm.Filaments = append([]FilamentInfo(nil), tm.Filaments...)
		}
		for i := range tm.Filaments {
			tm.Filaments[i].Type = SanitizeModelText(tm.Filaments[i].Type, 48)
			tm.Filaments[i].Vendor = SanitizeModelText(tm.Filaments[i].Vendor, 64)
			tm.Filaments[i].Profile = SanitizeModelText(tm.Filaments[i].Profile, maxPublicLabelRunes)
		}
		pub.ThreeMF = &tm
	}
	if s.Print != nil {
		pr := *s.Print
		pr.Slicer = SanitizeModelText(pr.Slicer, maxPublicLabelRunes)
		pr.PrinterModel = SanitizeModelText(pr.PrinterModel, maxPublicLabelRunes)
		pr.BedType = SanitizeModelText(pr.BedType, 64)
		if len(pr.Filaments) > maxPublicFilaments {
			pr.Filaments = append([]FilamentInfo(nil), pr.Filaments[:maxPublicFilaments]...)
		} else if len(pr.Filaments) > 0 {
			pr.Filaments = append([]FilamentInfo(nil), pr.Filaments...)
		}
		pub.Print = &pr
	}
	if s.CAD != nil {
		cad := *s.CAD
		cad.Schema = SanitizeModelText(cad.Schema, maxPublicLabelRunes)
		if len(cad.ProductNames) > maxPublicListEntries {
			cad.ProductNames = append([]string(nil), cad.ProductNames[:maxPublicListEntries]...)
		} else if len(cad.ProductNames) > 0 {
			cad.ProductNames = append([]string(nil), cad.ProductNames...)
		}
		for i := range cad.ProductNames {
			cad.ProductNames[i] = SanitizeModelText(cad.ProductNames[i], maxPublicLabelRunes)
		}
		pub.CAD = &cad
	}
	if s.Furniture != nil {
		f := s.Furniture
		pf := &FurnitureMetadata{
			Source:             SanitizeModelText(f.Source, 64),
			ProjectName:        SanitizeModelText(f.ProjectName, maxPublicLabelRunes),
			DefaultThicknessMm: f.DefaultThicknessMm,
			PanelCount:         f.PanelCount,
			TotalAreaM2:        f.TotalAreaM2,
			EstimatedSheets:    f.EstimatedSheets,
			SheetFormatMm:      f.SheetFormatMm,
			TotalEdgeBandingM:  f.TotalEdgeBandingM,
		}
		if len(f.Blocks) > 0 {
			pf.Blocks = append([]string(nil), f.Blocks[:min(len(f.Blocks), maxPublicListEntries)]...)
			for i := range pf.Blocks {
				pf.Blocks[i] = SanitizeModelText(pf.Blocks[i], maxPublicLabelRunes)
			}
		}
		if len(f.EdgeBandings) > 0 {
			pf.EdgeBandings = append([]EdgeBandingSummary(nil), f.EdgeBandings[:min(len(f.EdgeBandings), maxPublicListEntries)]...)
			for i := range pf.EdgeBandings {
				pf.EdgeBandings[i].Spec = SanitizeModelText(pf.EdgeBandings[i].Spec, maxPublicLabelRunes)
			}
		}
		if len(f.Hardware) > 0 {
			pf.Hardware = append([]HardwareSummary(nil), f.Hardware[:min(len(f.Hardware), maxPublicListEntries)]...)
			for i := range pf.Hardware {
				pf.Hardware[i].Name = SanitizeModelText(pf.Hardware[i].Name, maxPublicLabelRunes)
			}
		}
		pub.Furniture = pf
	}
	return pub
}

func IsSupported(path string) bool {
	ext := strings.ToLower(filepath.Ext(path))
	for _, s := range SupportedExtensions {
		if ext == s {
			return true
		}
	}
	return false
}

func FormatOf(path string) string {
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(path), "."))
	switch ext {
	case "stp":
		return "step"
	case "igs":
		return "iges"
	case "brp":
		return "brep"
	case "gco", "g":
		return "gcode"
	case "bscript", "js":
		return "bazis-script"
	case "bxml", "xml":
		return "bazis-xml"
	case "csv":
		return "cutlist-csv"
	case "b3d", "fr3d", "f3d":
		return "bazis-binary"
	default:
		return ext
	}
}

func safeInspectFSError(err error) error {
	if err == nil {
		return nil
	}
	var pathErr *os.PathError
	var linkErr *os.LinkError
	var sysErr *os.SyscallError
	if errors.As(err, &pathErr) || errors.As(err, &linkErr) || errors.As(err, &sysErr) {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("file not found")
		}
		if errors.Is(err, os.ErrPermission) {
			return errors.New("file permission denied")
		}
		return errors.New("could not read file")
	}
	return err
}

func InspectFile(path string) (summary *Summary, retErr error) {
	return InspectFileContext(context.Background(), path)
}

func InspectFileContext(ctx context.Context, path string) (summary *Summary, retErr error) {
	if ctx == nil {
		ctx = context.Background()
	}
	defer func() {
		if r := recover(); r != nil {
			summary = nil
			retErr = errors.New("could not parse 3D file")
		}
	}()
	info, err := os.Stat(path)
	if err != nil {
		return nil, safeInspectFSError(err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("path is not a regular file")
	}
	if info.Size() > maxInspectFileBytes {
		return nil, fmt.Errorf("file exceeds %d MiB limit", maxInspectFileBytes>>20)
	}
	format := FormatOf(path)
	s := &Summary{
		Format:    format,
		FileName:  filepath.Base(path),
		ByteCount: info.Size(),
	}
	switch format {
	case "stl":
		err = inspectSTL(path, s)
	case "3mf":
		err = inspect3MF(path, s)
	case "obj":
		err = inspectOBJ(path, s)
	case "glb":
		err = inspectGLB(path, s)
	case "vrm":
		err = inspectGLB(path, s)
	case "gltf":
		err = inspectGLTF(path, s)
	case "ply":
		err = inspectPLY(path, s)
	case "step", "iges":
		err = inspectCADText(path, s)
	case "brep":
		err = inspectBREP(path, s)
	case "3dm":
		err = inspect3DM(path, s)
	case "blend":
		err = inspectBlend(ctx, path, s)
	case "usd", "usda", "usdc", "usdz":
		err = inspectUSD(ctx, path, s)
	case "abc":
		err = inspectABC(ctx, path, s)
	case "amf":
		err = inspectAMF(path, s)
	case "gcode":
		err = inspectGcode(path, s)
	case "bgcode":
		err = inspectBGCode(path, s)
	case "off":
		err = inspectOFF(path, s)
	case "dxf":
		err = inspectDXF(path, s)
	case "dae":
		err = inspectDAE(path, s)
	case "kmz":
		err = inspectKMZ(path, s)
	case "wrl":
		err = inspectWRL(path, s)
	case "x3d":
		err = inspectX3D(path, s)
	case "fbx":
		err = inspectFBX(path, s)
	case "3ds":
		err = inspect3DS(path, s)
	case "lwo":
		err = inspectLWO(path, s)
	case "vtk":
		err = inspectVTK(path, s)
	case "vox":
		err = inspectVOX(path, s)
	case "pcd":
		err = inspectPCD(path, s)
	case "pts":
		err = inspectPointCloudText(path, s)
	case "bvh":
		err = inspectBVH(path, s)
	case "bazis-script":
		err = inspectBazisScript(path, s)
	case "bazis-xml":
		err = inspectBazisXML(path, s)
	case "cutlist-csv":
		err = inspectFurnitureCSV(path, s)
	case "bazis-binary":
		err = inspectBazisBinary(path, s)
	default:
		return nil, fmt.Errorf("unsupported 3D format: %s", format)
	}
	if err != nil {
		return nil, safeInspectFSError(err)
	}
	return s, nil
}

type vec3 [3]float64

func isFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func isFiniteVec3(v vec3) bool {
	return isFinite(v[0]) && isFinite(v[1]) && isFinite(v[2])
}

type quantKey struct {
	x, y, z int64
}

func quantize(v vec3) quantKey {
	const scale = 1e4
	return quantKey{
		x: int64(math.Round(v[0] * scale)),
		y: int64(math.Round(v[1] * scale)),
		z: int64(math.Round(v[2] * scale)),
	}
}

type edgeKey struct {
	a, b quantKey
}

type edgeDir struct {
	fwd uint32
	rev uint32
}

type triShellEntry struct {
	vIdx      int
	signedVol float64
	min, max  vec3
	a, b, c   vec3
}

func makeDirectedEdge(u, v quantKey) (edgeKey, bool) {
	if u.x < v.x || (u.x == v.x && (u.y < v.y || (u.y == v.y && u.z <= v.z))) {
		return edgeKey{a: u, b: v}, true
	}
	return edgeKey{a: v, b: u}, false
}

type meshAccum struct {
	min, max           vec3
	hasVerts           bool
	triangles          int
	signedVolMm3       float64
	areaMm2            float64
	edges              map[edgeKey]edgeDir
	vertIDs            map[quantKey]int
	ufParent           []int
	triShells          []triShellEntry
	trackEdges         bool
	edgeBudgetExceeded bool
	nonFinite          bool
}

func newMeshAccum(trackEdges bool) *meshAccum {
	m := &meshAccum{
		min:        vec3{math.Inf(1), math.Inf(1), math.Inf(1)},
		max:        vec3{math.Inf(-1), math.Inf(-1), math.Inf(-1)},
		trackEdges: trackEdges,
	}
	if trackEdges {
		m.edges = make(map[edgeKey]edgeDir, 1024)
		m.vertIDs = make(map[quantKey]int, 1024)
	}
	return m
}

func (m *meshAccum) internVert(q quantKey) int {
	if id, ok := m.vertIDs[q]; ok {
		return id
	}
	id := len(m.ufParent)
	m.vertIDs[q] = id
	m.ufParent = append(m.ufParent, id)
	return id
}

func (m *meshAccum) ufFind(x int) int {
	for m.ufParent[x] != x {
		m.ufParent[x] = m.ufParent[m.ufParent[x]]
		x = m.ufParent[x]
	}
	return x
}

func (m *meshAccum) ufUnion(a, b int) {
	ra, rb := m.ufFind(a), m.ufFind(b)
	if ra != rb {
		m.ufParent[rb] = ra
	}
}

func (m *meshAccum) recordDirectedEdge(u, v quantKey) {
	if u == v {
		return
	}
	ek, isFwd := makeDirectedEdge(u, v)
	ed := m.edges[ek]
	if isFwd {
		ed.fwd++
	} else {
		ed.rev++
	}
	m.edges[ek] = ed
}

func (m *meshAccum) expand(v vec3) error {
	if !isFiniteVec3(v) {
		m.nonFinite = true
		return errors.New("model contains non-finite vertex coordinates")
	}
	m.hasVerts = true
	for i := 0; i < 3; i++ {
		if v[i] < m.min[i] {
			m.min[i] = v[i]
		}
		if v[i] > m.max[i] {
			m.max[i] = v[i]
		}
	}
	return nil
}

func (m *meshAccum) addTri(a, b, c vec3) error {
	if err := m.expand(a); err != nil {
		return err
	}
	if err := m.expand(b); err != nil {
		return err
	}
	if err := m.expand(c); err != nil {
		return err
	}
	m.triangles++

	cx := b[1]*c[2] - b[2]*c[1]
	cy := b[2]*c[0] - b[0]*c[2]
	cz := b[0]*c[1] - b[1]*c[0]
	triVol := (a[0]*cx + a[1]*cy + a[2]*cz) / 6.0
	m.signedVolMm3 += triVol

	abx, aby, abz := b[0]-a[0], b[1]-a[1], b[2]-a[2]
	acx, acy, acz := c[0]-a[0], c[1]-a[1], c[2]-a[2]
	nx := aby*acz - abz*acy
	ny := abz*acx - abx*acz
	nz := abx*acy - aby*acx
	m.areaMm2 += 0.5 * math.Sqrt(nx*nx+ny*ny+nz*nz)

	if m.trackEdges {
		if m.triangles > maxManifoldTriangles {
			m.trackEdges = false
			m.edgeBudgetExceeded = true
			m.edges = nil
			m.vertIDs = nil
			m.ufParent = nil
			m.triShells = nil
			return nil
		}
		qa, qb, qc := quantize(a), quantize(b), quantize(c)
		m.recordDirectedEdge(qa, qb)
		m.recordDirectedEdge(qb, qc)
		m.recordDirectedEdge(qc, qa)
		ia, ib, ic := m.internVert(qa), m.internVert(qb), m.internVert(qc)
		m.ufUnion(ia, ib)
		m.ufUnion(ib, ic)
		m.triShells = append(m.triShells, triShellEntry{
			vIdx:      ia,
			signedVol: triVol,
			min: vec3{
				min(a[0], min(b[0], c[0])),
				min(a[1], min(b[1], c[1])),
				min(a[2], min(b[2], c[2])),
			},
			max: vec3{
				max(a[0], max(b[0], c[0])),
				max(a[1], max(b[1], c[1])),
				max(a[2], max(b[2], c[2])),
			},
			a: a,
			b: b,
			c: c,
		})
	}
	return nil
}

var containmentRays = [3]vec3{
	{1.0, 0.3713906763541037, 0.2182178902359924},
	{0.2873478855663454, 1.0, 0.4193139346887673},
	{0.19611613513818404, 0.4902903378454601, 1.0},
}

func rayHitsTri(orig, dir, a, b, c vec3) bool {
	const eps = 1e-11
	e1x, e1y, e1z := b[0]-a[0], b[1]-a[1], b[2]-a[2]
	e2x, e2y, e2z := c[0]-a[0], c[1]-a[1], c[2]-a[2]
	hx := dir[1]*e2z - dir[2]*e2y
	hy := dir[2]*e2x - dir[0]*e2z
	hz := dir[0]*e2y - dir[1]*e2x
	det := e1x*hx + e1y*hy + e1z*hz
	if det > -eps && det < eps {
		return false
	}
	invDet := 1.0 / det
	sx, sy, sz := orig[0]-a[0], orig[1]-a[1], orig[2]-a[2]
	u := invDet * (sx*hx + sy*hy + sz*hz)
	if u < 0.0 || u > 1.0 {
		return false
	}
	qx := sy*e1z - sz*e1y
	qy := sz*e1x - sx*e1z
	qz := sx*e1y - sy*e1x
	v := invDet * (dir[0]*qx + dir[1]*qy + dir[2]*qz)
	if v < 0.0 || u+v > 1.0 {
		return false
	}
	t := invDet * (e2x*qx + e2y*qy + e2z*qz)
	return t > 1e-7
}

func pointInsideShellTris(p vec3, tris []triShellEntry) bool {
	insideVotes := 0
	for _, dir := range containmentRays {
		hits := 0
		for i := range tris {
			t := &tris[i]
			if rayHitsTri(p, dir, t.a, t.b, t.c) {
				hits++
			}
		}
		if hits%2 == 1 {
			insideVotes++
		}
	}
	return insideVotes >= 2
}

func sampleShellPoints(tris []triShellEntry) []vec3 {
	if len(tris) == 0 {
		return nil
	}
	first := tris[0]
	pts := make([]vec3, 0, 7)
	pts = append(pts, vec3{
		(first.a[0] + first.b[0] + first.c[0]) / 3.0,
		(first.a[1] + first.b[1] + first.c[1]) / 3.0,
		(first.a[2] + first.b[2] + first.c[2]) / 3.0,
	})
	extremes := [6]vec3{first.a, first.a, first.a, first.a, first.a, first.a}
	for _, t := range tris {
		for _, v := range [3]vec3{t.a, t.b, t.c} {
			if v[0] < extremes[0][0] {
				extremes[0] = v
			}
			if v[0] > extremes[1][0] {
				extremes[1] = v
			}
			if v[1] < extremes[2][1] {
				extremes[2] = v
			}
			if v[1] > extremes[3][1] {
				extremes[3] = v
			}
			if v[2] < extremes[4][2] {
				extremes[4] = v
			}
			if v[2] > extremes[5][2] {
				extremes[5] = v
			}
		}
	}
	for _, cand := range extremes {
		dup := false
		for _, ex := range pts {
			if math.Abs(ex[0]-cand[0]) < 1e-6 && math.Abs(ex[1]-cand[1]) < 1e-6 && math.Abs(ex[2]-cand[2]) < 1e-6 {
				dup = true
				break
			}
		}
		if !dup {
			pts = append(pts, cand)
		}
	}
	return pts
}

func round2(v float64) float64 { return math.Round(v*100) / 100 }
func round3(v float64) float64 { return math.Round(v*1000) / 1000 }

func (m *meshAccum) computeManifold() *ManifoldReport {
	if m.triangles == 0 {
		return &ManifoldReport{
			Status:  "inapplicable",
			Checked: false,
			Reason:  "no_triangles",
		}
	}
	if m.edgeBudgetExceeded || !m.trackEdges {
		reason := "unchecked"
		if m.edgeBudgetExceeded || m.triangles > maxManifoldTriangles {
			reason = "exceeds_250k_triangles"
		}
		return &ManifoldReport{
			Status:  "unchecked",
			Checked: false,
			Reason:  reason,
		}
	}
	openEdges := 0
	nonManifold := 0
	inconsistentWinding := 0
	for _, ed := range m.edges {
		total := ed.fwd + ed.rev
		if total == 1 {
			openEdges++
		} else if total > 2 {
			nonManifold++
		} else if total == 2 && (ed.fwd != 1 || ed.rev != 1) {
			inconsistentWinding++
		}
	}
	standaloneInvertedShell := false
	orientationAmbiguous := false
	if openEdges == 0 && nonManifold == 0 && inconsistentWinding == 0 && len(m.triShells) > 0 {
		type shellInfo struct {
			vol      float64
			min, max vec3
			tris     []triShellEntry
		}
		shells := make(map[int]*shellInfo)
		for _, t := range m.triShells {
			root := m.ufFind(t.vIdx)
			sh, ok := shells[root]
			if !ok {
				sh = &shellInfo{min: t.min, max: t.max}
				shells[root] = sh
			} else {
				for i := 0; i < 3; i++ {
					if t.min[i] < sh.min[i] {
						sh.min[i] = t.min[i]
					}
					if t.max[i] > sh.max[i] {
						sh.max[i] = t.max[i]
					}
				}
			}
			sh.vol += t.signedVol
			sh.tris = append(sh.tris, t)
		}
		containmentWork := 0
		for id, neg := range shells {
			if neg.vol >= -1e-6 {
				continue
			}
			var candPos []*shellInfo
			var candNeg []*shellInfo
			for otherID, other := range shells {
				if otherID == id {
					continue
				}
				if other.min[0] <= neg.min[0]+1e-3 && other.max[0] >= neg.max[0]-1e-3 &&
					other.min[1] <= neg.min[1]+1e-3 && other.max[1] >= neg.max[1]-1e-3 &&
					other.min[2] <= neg.min[2]+1e-3 && other.max[2] >= neg.max[2]-1e-3 {
					if other.vol > 1e-6 {
						candPos = append(candPos, other)
					} else if other.vol < -1e-6 {
						candNeg = append(candNeg, other)
					}
				}
			}
			if len(candPos) == 0 {
				standaloneInvertedShell = true
				break
			}
			samples := sampleShellPoints(neg.tris)
			candTris := 0
			for _, sh := range candPos {
				candTris += len(sh.tris)
			}
			for _, sh := range candNeg {
				candTris += len(sh.tris)
			}
			containmentWork += candTris * len(samples) * len(containmentRays)
			if containmentWork > maxContainmentTriChecks {
				orientationAmbiguous = true
				break
			}
			allInside := true
			for _, pt := range samples {
				encPos := 0
				for _, pos := range candPos {
					if pointInsideShellTris(pt, pos.tris) {
						encPos++
					}
				}
				encNeg := 0
				for _, oth := range candNeg {
					if pointInsideShellTris(pt, oth.tris) {
						encNeg++
					}
				}
				if encPos <= encNeg {
					allInside = false
					break
				}
			}
			if !allInside {
				standaloneInvertedShell = true
				break
			}
		}
	}
	totalNonManifold := nonManifold + inconsistentWinding
	wt := openEdges == 0 && totalNonManifold == 0
	inv := m.signedVolMm3 < -1e-6 || inconsistentWinding > 0 || standaloneInvertedShell || orientationAmbiguous
	status := "watertight"
	reason := ""
	if totalNonManifold > 0 {
		status = "non_manifold"
		if inconsistentWinding > 0 && nonManifold == 0 {
			reason = "inconsistent_winding"
		}
	} else if openEdges > 0 {
		status = "open"
	} else if orientationAmbiguous {
		reason = "ambiguous_shell_orientation"
	} else if standaloneInvertedShell && m.signedVolMm3 >= -1e-6 {
		reason = "inverted_shell"
	}
	return &ManifoldReport{
		Status:           status,
		Checked:          true,
		Watertight:       &wt,
		OpenEdges:        &openEdges,
		NonManifoldEdges: &totalNonManifold,
		InvertedWinding:  &inv,
		Reason:           reason,
	}
}

func (m *meshAccum) validSolidVolumeCm3(rep *ManifoldReport) *float64 {
	if rep == nil || !rep.Checked || rep.Watertight == nil || !*rep.Watertight {
		return nil
	}
	if rep.InvertedWinding != nil && *rep.InvertedWinding {
		return nil
	}
	if m.signedVolMm3 <= 1e-9 || !isFinite(m.signedVolMm3) {
		return nil
	}
	vol := round3(m.signedVolMm3 / 1000.0)
	return &vol
}

func (m *meshAccum) finalizeInto(s *Summary) error {
	if m.nonFinite || !isFinite(m.areaMm2) || !isFinite(m.signedVolMm3) {
		return errors.New("model contains non-finite geometry values")
	}
	s.Triangles = m.triangles
	if !m.hasVerts {
		s.Manifold = m.computeManifold()
		return nil
	}
	bbox := [6]float64{
		round3(m.min[0]), round3(m.min[1]), round3(m.min[2]),
		round3(m.max[0]), round3(m.max[1]), round3(m.max[2]),
	}
	dims := [3]float64{
		round2(m.max[0] - m.min[0]),
		round2(m.max[1] - m.min[1]),
		round2(m.max[2] - m.min[2]),
	}
	s.BBox = &bbox
	s.DimensionsMm = &dims

	rep := m.computeManifold()
	s.Manifold = rep

	if m.triangles > 0 {
		areaCm2 := round2(m.areaMm2 / 100.0)
		s.SurfaceAreaCm2 = &areaCm2
		if vol := m.validSolidVolumeCm3(rep); vol != nil {
			s.VolumeCm3 = vol
			masses := make(map[string]float64, len(materialDensities))
			for name, density := range materialDensities {
				masses[name] = round2(*vol * density)
			}
			s.EstimatedMassG = masses
		}
	}
	return nil
}

func inspectSTL(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(data) < 15 {
		return errors.New("STL file is too short")
	}

	isBinary := false
	if len(data) >= 84 {
		triCount := binary.LittleEndian.Uint32(data[80:84])
		expected := int64(84) + int64(triCount)*50
		if expected == int64(len(data)) {
			isBinary = true
		}
	}

	if isBinary {
		triCount := int(binary.LittleEndian.Uint32(data[80:84]))
		if triCount == 0 {
			return errors.New("STL contains no triangles")
		}
		if triCount > maxSTLTriangles {
			return fmt.Errorf("STL triangle count %d exceeds limit %d", triCount, maxSTLTriangles)
		}
		acc := newMeshAccum(triCount <= maxManifoldTriangles)
		if triCount > maxManifoldTriangles {
			acc.edgeBudgetExceeded = true
		}
		offset := 84
		for i := 0; i < triCount; i++ {
			a := vec3{
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+12 : offset+16]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+16 : offset+20]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+20 : offset+24]))),
			}
			b := vec3{
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+24 : offset+28]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+28 : offset+32]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+32 : offset+36]))),
			}
			c := vec3{
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+36 : offset+40]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+40 : offset+44]))),
				float64(math.Float32frombits(binary.LittleEndian.Uint32(data[offset+44 : offset+48]))),
			}
			if err := acc.addTri(a, b, c); err != nil {
				return err
			}
			offset += 50
		}
		s.Vertices = triCount * 3
		return acc.finalizeInto(s)
	}

	acc := newMeshAccum(true)
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	var verts [3]vec3
	vIdx := 0
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "vertex") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 4 {
			continue
		}
		x, err1 := strconv.ParseFloat(fields[1], 64)
		y, err2 := strconv.ParseFloat(fields[2], 64)
		z, err3 := strconv.ParseFloat(fields[3], 64)
		if err1 != nil || err2 != nil || err3 != nil || !isFinite(x) || !isFinite(y) || !isFinite(z) {
			return errors.New("ASCII STL contains invalid or non-finite vertex coordinates")
		}
		verts[vIdx] = vec3{x, y, z}
		vIdx++
		if vIdx == 3 {
			if acc.triangles >= maxSTLTriangles {
				return fmt.Errorf("STL triangle count exceeds limit %d", maxSTLTriangles)
			}
			if err := acc.addTri(verts[0], verts[1], verts[2]); err != nil {
				return err
			}
			vIdx = 0
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if acc.triangles == 0 {
		return errors.New("STL contains no valid triangles")
	}
	s.Vertices = acc.triangles * 3
	return acc.finalizeInto(s)
}

type xml3MFModel struct {
	Unit     string `xml:"unit,attr"`
	Metadata []struct {
		Name  string `xml:"name,attr"`
		Value string `xml:",chardata"`
	} `xml:"metadata"`
	Resources struct {
		Objects []xml3MFObject `xml:"object"`
	} `xml:"resources"`
	Build struct {
		Items []xml3MFBuildItem `xml:"item"`
	} `xml:"build"`
}

type xml3MFBuildItem struct {
	ObjectID  string
	Transform string
	Printable string
	UUID      string
}

func (b *xml3MFBuildItem) UnmarshalXML(d *xml.Decoder, start xml.StartElement) error {
	for _, attr := range start.Attr {
		switch attr.Name.Local {
		case "objectid":
			b.ObjectID = attr.Value
		case "transform":
			b.Transform = attr.Value
		case "printable":
			b.Printable = attr.Value
		case "UUID":
			b.UUID = attr.Value
		}
	}
	return d.Skip()
}

type xml3MFObject struct {
	ID   string `xml:"id,attr"`
	Name string `xml:"name,attr"`
	Mesh *struct {
		Vertices struct {
			List []struct {
				X float64 `xml:"x,attr"`
				Y float64 `xml:"y,attr"`
				Z float64 `xml:"z,attr"`
			} `xml:"vertex"`
		} `xml:"vertices"`
		Triangles struct {
			List []struct {
				V1 int `xml:"v1,attr"`
				V2 int `xml:"v2,attr"`
				V3 int `xml:"v3,attr"`
			} `xml:"triangle"`
		} `xml:"triangles"`
	} `xml:"mesh"`
	Components *struct {
		List []xml3MFComponent `xml:"component"`
	} `xml:"components"`
}

type xml3MFComponent struct {
	ObjectID  string
	Transform string
	Path      string
}

func (c *xml3MFComponent) UnmarshalXML(d *xml.Decoder, start xml.StartElement) error {
	for _, attr := range start.Attr {
		switch attr.Name.Local {
		case "objectid":
			c.ObjectID = attr.Value
		case "transform":
			c.Transform = attr.Value
		case "path":
			c.Path = attr.Value
		}
	}
	return d.Skip()
}

type mat3x4 [12]float64

func identity3x4() mat3x4 {
	return mat3x4{1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0}
}

func parseTransform3MF(raw string, unitScale float64) (mat3x4, error) {
	if strings.TrimSpace(raw) == "" {
		return identity3x4(), nil
	}
	parts := strings.Fields(raw)
	if len(parts) != 12 {
		return identity3x4(), errors.New("invalid 3MF transform matrix")
	}
	var m mat3x4
	for i := 0; i < 12; i++ {
		v, err := strconv.ParseFloat(parts[i], 64)
		if err != nil || !isFinite(v) {
			return identity3x4(), errors.New("invalid or non-finite 3MF transform matrix")
		}
		m[i] = v
	}
	m[9] *= unitScale
	m[10] *= unitScale
	m[11] *= unitScale
	return m, nil
}

func mul3x4(parent, child mat3x4) mat3x4 {
	var r mat3x4
	for row := 0; row < 3; row++ {
		c0, c1, c2 := child[row*3+0], child[row*3+1], child[row*3+2]
		r[row*3+0] = c0*parent[0] + c1*parent[3] + c2*parent[6]
		r[row*3+1] = c0*parent[1] + c1*parent[4] + c2*parent[7]
		r[row*3+2] = c0*parent[2] + c1*parent[5] + c2*parent[8]
	}
	tx, ty, tz := child[9], child[10], child[11]
	r[9] = tx*parent[0] + ty*parent[3] + tz*parent[6] + parent[9]
	r[10] = tx*parent[1] + ty*parent[4] + tz*parent[7] + parent[10]
	r[11] = tx*parent[2] + ty*parent[5] + tz*parent[8] + parent[11]
	return r
}

func apply3x4(m mat3x4, v vec3) vec3 {
	return vec3{
		v[0]*m[0] + v[1]*m[3] + v[2]*m[6] + m[9],
		v[0]*m[1] + v[1]*m[4] + v[2]*m[7] + m[10],
		v[0]*m[2] + v[1]*m[5] + v[2]*m[8] + m[11],
	}
}

func readZipLimited(f *zip.File, budget *int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	limit := *budget
	if limit > maxSingle3MFEntryBytes {
		limit = maxSingle3MFEntryBytes
	}
	limited := io.LimitReader(rc, limit+1)
	data, err := io.ReadAll(limited)
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, errors.New("3MF archive exceeds decompressed size budget")
	}
	*budget -= int64(len(data))
	return data, nil
}

func unitScaleToMm(unit string) float64 {
	switch strings.ToLower(strings.TrimSpace(unit)) {
	case "micron":
		return 0.001
	case "centimeter":
		return 10.0
	case "meter":
		return 1000.0
	case "inch":
		return 25.4
	case "foot":
		return 304.8
	default:
		return 1.0
	}
}

func printerModelName(id string) string {
	switch id {
	case "N1":
		return "Bambu Lab A1 mini"
	case "N2S":
		return "Bambu Lab A1"
	case "C11":
		return "Bambu Lab P1P"
	case "C12":
		return "Bambu Lab P1S"
	case "BL-P001":
		return "Bambu Lab X1 Carbon"
	case "BL-P002":
		return "Bambu Lab X1"
	case "C13":
		return "Bambu Lab X1E"
	case "O1D":
		return "Bambu Lab H2D"
	default:
		return id
	}
}

func inspect3MF(path string, s *Summary) error {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return errors.New("invalid 3MF archive")
	}
	defer zr.Close()

	if len(zr.File) > max3MFEntries {
		return fmt.Errorf("3MF archive exceeds maximum entry count (%d)", max3MFEntries)
	}

	files := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		norm := strings.TrimPrefix(strings.ReplaceAll(f.Name, "\\", "/"), "/")
		files[norm] = f
	}

	budget := int64(maxDecompressed3MFBytes)
	modelCache := make(map[string]*xml3MFModel)
	loadModel := func(rel string) (*xml3MFModel, error) {
		norm := strings.TrimPrefix(strings.ReplaceAll(rel, "\\", "/"), "/")
		if m, ok := modelCache[norm]; ok {
			return m, nil
		}
		zf, ok := files[norm]
		if !ok {
			return nil, fmt.Errorf("missing 3MF model file: %s", norm)
		}
		data, err := readZipLimited(zf, &budget)
		if err != nil {
			return nil, err
		}
		var m xml3MFModel
		if err := xml.Unmarshal(data, &m); err != nil {
			return nil, err
		}
		modelCache[norm] = &m
		return &m, nil
	}

	rootPath := "3D/3dmodel.model"
	if _, ok := files[rootPath]; !ok {
		for k := range files {
			if strings.HasSuffix(strings.ToLower(k), ".model") {
				rootPath = k
				break
			}
		}
	}
	rootModel, err := loadModel(rootPath)
	if err != nil {
		return err
	}

	meta := &ThreeMFMetadata{}
	for _, md := range rootModel.Metadata {
		if md.Name == "Application" {
			meta.Application = strings.TrimSpace(md.Value)
		}
	}

	objNames := make(map[string]string)
	objExtruders := make(map[string]int)
	plateQueues := make(map[string][]int)

	if msFile, ok := files["Metadata/model_settings.config"]; ok {
		data, err := readZipLimited(msFile, &budget)
		if err != nil {
			return err
		}
		parseModelSettings(data, objNames, objExtruders, plateQueues, meta)
	}
	if siFile, ok := files["Metadata/slice_info.config"]; ok {
		data, err := readZipLimited(siFile, &budget)
		if err != nil {
			return err
		}
		parseSliceInfo(data, meta)
	}
	if psFile, ok := files["Metadata/project_settings.config"]; ok {
		data, err := readZipLimited(psFile, &budget)
		if err != nil {
			return err
		}
		parseProjectSettings(data, meta)
	}
	for name, zf := range files {
		low := strings.ToLower(name)
		if strings.HasPrefix(low, "metadata/plate_") && strings.HasSuffix(low, ".gcode") {
			meta.HasGcode = true
			meta.GcodeEntries = append(meta.GcodeEntries, name)
			numStr := strings.TrimSuffix(strings.TrimPrefix(low, "metadata/plate_"), ".gcode")
			if pid, err := strconv.Atoi(numStr); err == nil && pid > 0 {
				for i := range meta.Plates {
					if meta.Plates[i].ID == pid {
						meta.Plates[i].HasGcode = true
						meta.Plates[i].GcodeEntry = name
					}
				}
			}
		}
		if strings.HasPrefix(low, "metadata/plate_") && strings.HasSuffix(low, ".json") {
			if data, err := readZipLimited(zf, &budget); err == nil {
				parsePlateJSONFallback(data, meta)
			}
		}
	}
	sort.Strings(meta.GcodeEntries)
	if meta.BedSizeMm == nil {
		switch meta.PrinterModelID {
		case "N1":
			meta.BedSizeMm = &[3]float64{180, 180, 180}
		case "N2S", "C11", "C12", "C13", "BL-P001", "BL-P002":
			meta.BedSizeMm = &[3]float64{256, 256, 256}
		case "O1D":
			meta.BedSizeMm = &[3]float64{350, 320, 325}
		}
	}
	for i := range meta.Plates {
		if meta.Plates[i].BedType == "" && meta.BedType != "" {
			meta.Plates[i].BedType = meta.BedType
		}
		if meta.Plates[i].BedSizeMm == nil && meta.BedSizeMm != nil {
			bs := *meta.BedSizeMm
			meta.Plates[i].BedSizeMm = &bs
		}
		if meta.Plates[i].LayerHeightMm == 0 && meta.LayerHeightMm > 0 {
			meta.Plates[i].LayerHeightMm = meta.LayerHeightMm
		}
	}

	filamentColors := make(map[int]string)
	for _, f := range meta.Filaments {
		if f.Color != "" {
			filamentColors[f.ID] = f.Color
		}
	}

	rootScale := unitScaleToMm(rootModel.Unit)
	totalAcc := newMeshAccum(true)
	totalVerts := 0
	expandedInstances := 0
	expandedTriangles := 0

	var walkObject func(modelPath, objID string, xform mat3x4, depth int, activeStack map[string]bool, partAcc *meshAccum) error
	walkObject = func(modelPath, objID string, xform mat3x4, depth int, activeStack map[string]bool, partAcc *meshAccum) error {
		if depth > max3MFDepth {
			return fmt.Errorf("3MF component nesting exceeds maximum depth (%d)", max3MFDepth)
		}
		expandedInstances++
		if expandedInstances > max3MFInstances {
			return fmt.Errorf("3MF archive exceeds expanded instance budget (%d)", max3MFInstances)
		}
		normPath := strings.TrimPrefix(strings.ReplaceAll(modelPath, "\\", "/"), "/")
		stackKey := normPath + "#" + objID
		if activeStack[stackKey] {
			return fmt.Errorf("3MF component cycle detected at %s", stackKey)
		}
		activeStack[stackKey] = true
		defer delete(activeStack, stackKey)

		m, err := loadModel(normPath)
		if err != nil {
			return err
		}
		mScale := rootScale
		if strings.TrimSpace(m.Unit) != "" {
			mScale = unitScaleToMm(m.Unit)
		}
		var target *xml3MFObject
		for i := range m.Resources.Objects {
			if m.Resources.Objects[i].ID == objID {
				target = &m.Resources.Objects[i]
				break
			}
		}
		if target == nil {
			return nil
		}
		if target.Mesh != nil {
			verts := target.Mesh.Vertices.List
			totalVerts += len(verts)
			for _, tri := range target.Mesh.Triangles.List {
				if tri.V1 < 0 || tri.V1 >= len(verts) || tri.V2 < 0 || tri.V2 >= len(verts) || tri.V3 < 0 || tri.V3 >= len(verts) {
					continue
				}
				expandedTriangles++
				if expandedTriangles > max3MFTriangles {
					return fmt.Errorf("3MF archive exceeds expanded triangle budget (%d)", max3MFTriangles)
				}
				v0 := apply3x4(xform, vec3{verts[tri.V1].X * mScale, verts[tri.V1].Y * mScale, verts[tri.V1].Z * mScale})
				v1 := apply3x4(xform, vec3{verts[tri.V2].X * mScale, verts[tri.V2].Y * mScale, verts[tri.V2].Z * mScale})
				v2 := apply3x4(xform, vec3{verts[tri.V3].X * mScale, verts[tri.V3].Y * mScale, verts[tri.V3].Z * mScale})
				if err := totalAcc.addTri(v0, v1, v2); err != nil {
					return err
				}
				if err := partAcc.addTri(v0, v1, v2); err != nil {
					return err
				}
			}
		}
		if target.Components != nil {
			for _, comp := range target.Components.List {
				nextPath := normPath
				if comp.Path != "" {
					nextPath = comp.Path
				}
				compMat, err := parseTransform3MF(comp.Transform, mScale)
				if err != nil {
					return err
				}
				nextXform := mul3x4(xform, compMat)
				if err := walkObject(nextPath, comp.ObjectID, nextXform, depth+1, activeStack, partAcc); err != nil {
					return err
				}
			}
		}
		return nil
	}

	objOccurrence := make(map[string]int)
	plateByID := make(map[int]*PlateSummary, len(meta.Plates))
	for i := range meta.Plates {
		plateByID[meta.Plates[i].ID] = &meta.Plates[i]
	}

	if len(rootModel.Build.Items) > 0 {
		for idx, item := range rootModel.Build.Items {
			partAcc := newMeshAccum(true)
			xform, err := parseTransform3MF(item.Transform, rootScale)
			if err != nil {
				return err
			}
			activeStack := make(map[string]bool)
			if err := walkObject(rootPath, item.ObjectID, xform, 0, activeStack, partAcc); err != nil {
				return err
			}
			name := objNames[item.ObjectID]
			if name == "" {
				for _, obj := range rootModel.Resources.Objects {
					if obj.ID == item.ObjectID && obj.Name != "" {
						name = obj.Name
						break
					}
				}
			}
			if name == "" {
				name = fmt.Sprintf("Object %s", item.ObjectID)
			}
			occ := objOccurrence[item.ObjectID]
			objOccurrence[item.ObjectID] = occ + 1
			plateID := 0
			if q := plateQueues[item.ObjectID]; len(q) > 0 {
				if occ < len(q) {
					plateID = q[occ]
				} else {
					plateID = q[len(q)-1]
				}
			}
			extruder := objExtruders[item.ObjectID]
			color := filamentColors[extruder]
			partID := fmt.Sprintf("item-%d-obj-%s", idx, item.ObjectID)
			part := PartSummary{
				ID:        partID,
				Name:      name,
				Triangles: partAcc.triangles,
				Extruder:  extruder,
				Color:     color,
				PlateID:   plateID,
			}
			if plateID > 0 {
				if pl, ok := plateByID[plateID]; ok {
					pl.PartIDs = append(pl.PartIDs, partID)
				}
			}
			if partAcc.hasVerts {
				dims := [3]float64{
					round2(partAcc.max[0] - partAcc.min[0]),
					round2(partAcc.max[1] - partAcc.min[1]),
					round2(partAcc.max[2] - partAcc.min[2]),
				}
				part.Dimensions = &dims
				partManifold := partAcc.computeManifold()
				part.VolumeCm3 = partAcc.validSolidVolumeCm3(partManifold)
			}
			s.Parts = append(s.Parts, part)
		}
	} else {
		for _, obj := range rootModel.Resources.Objects {
			if obj.Mesh == nil {
				continue
			}
			partAcc := newMeshAccum(true)
			activeStack := make(map[string]bool)
			if err := walkObject(rootPath, obj.ID, identity3x4(), 0, activeStack, partAcc); err != nil {
				return err
			}
			name := obj.Name
			if name == "" {
				name = fmt.Sprintf("Object %s", obj.ID)
			}
			part := PartSummary{ID: fmt.Sprintf("obj-%s", obj.ID), Name: name, Triangles: partAcc.triangles}
			if partAcc.hasVerts {
				dims := [3]float64{
					round2(partAcc.max[0] - partAcc.min[0]),
					round2(partAcc.max[1] - partAcc.min[1]),
					round2(partAcc.max[2] - partAcc.min[2]),
				}
				part.Dimensions = &dims
				partManifold := partAcc.computeManifold()
				part.VolumeCm3 = partAcc.validSolidVolumeCm3(partManifold)
			}
			s.Parts = append(s.Parts, part)
		}
	}

	s.Vertices = totalVerts
	if err := totalAcc.finalizeInto(s); err != nil {
		return err
	}
	s.ThreeMF = meta
	return nil
}

func parseModelSettings(data []byte, objNames map[string]string, objExtruders map[string]int, plateQueues map[string][]int, meta *ThreeMFMetadata) {
	var cfg struct {
		Objects []struct {
			ID       string `xml:"id,attr"`
			Metadata []struct {
				Key   string `xml:"key,attr"`
				Value string `xml:"value,attr"`
			} `xml:"metadata"`
		} `xml:"object"`
		Plates []struct {
			Metadata []struct {
				Key   string `xml:"key,attr"`
				Value string `xml:"value,attr"`
			} `xml:"metadata"`
			Instances []struct {
				Metadata []struct {
					Key   string `xml:"key,attr"`
					Value string `xml:"value,attr"`
				} `xml:"metadata"`
			} `xml:"model_instance"`
		} `xml:"plate"`
	}
	if err := xml.Unmarshal(data, &cfg); err != nil {
		return
	}
	for _, obj := range cfg.Objects {
		for _, md := range obj.Metadata {
			switch md.Key {
			case "name":
				if md.Value != "" {
					objNames[obj.ID] = md.Value
				}
			case "extruder":
				if n, err := strconv.Atoi(md.Value); err == nil {
					objExtruders[obj.ID] = n
				}
			}
		}
	}
	for idx, p := range cfg.Plates {
		ps := PlateSummary{ID: idx + 1, Name: fmt.Sprintf("Plate %d", idx+1)}
		for _, md := range p.Metadata {
			switch md.Key {
			case "plater_id":
				if n, err := strconv.Atoi(md.Value); err == nil && n > 0 {
					ps.ID = n
				}
			case "plater_name":
				if strings.TrimSpace(md.Value) != "" {
					ps.Name = strings.TrimSpace(md.Value)
				}
			}
		}
		seen := make(map[string]bool)
		for _, inst := range p.Instances {
			for _, md := range inst.Metadata {
				if md.Key == "object_id" && md.Value != "" {
					plateQueues[md.Value] = append(plateQueues[md.Value], ps.ID)
					if !seen[md.Value] {
						seen[md.Value] = true
						ps.ObjectIDs = append(ps.ObjectIDs, md.Value)
					}
				}
			}
		}
		meta.Plates = append(meta.Plates, ps)
	}
}

func parseSliceInfo(data []byte, meta *ThreeMFMetadata) {
	var cfg struct {
		Plates []struct {
			Metadata []struct {
				Key   string `xml:"key,attr"`
				Value string `xml:"value,attr"`
			} `xml:"metadata"`
			Filaments []struct {
				ID    int     `xml:"id,attr"`
				Type  string  `xml:"type,attr"`
				Color string  `xml:"color,attr"`
				UsedM float64 `xml:"used_m,attr"`
				UsedG float64 `xml:"used_g,attr"`
			} `xml:"filament"`
			LayerLists struct {
				List []struct {
					Ranges string `xml:"layer_ranges,attr"`
				} `xml:"layer_filament_list"`
			} `xml:"layer_filament_lists"`
		} `xml:"plate"`
	}
	if err := xml.Unmarshal(data, &cfg); err != nil || len(cfg.Plates) == 0 {
		return
	}

	findOrAddPlate := func(id int) *PlateSummary {
		for i := range meta.Plates {
			if meta.Plates[i].ID == id {
				return &meta.Plates[i]
			}
		}
		meta.Plates = append(meta.Plates, PlateSummary{ID: id, Name: fmt.Sprintf("Plate %d", id)})
		return &meta.Plates[len(meta.Plates)-1]
	}

	for idx, p := range cfg.Plates {
		plateID := idx + 1
		var printerModelID string
		var nozzleMm float64
		var predSec int
		var weightG float64
		var supportUsed bool
		for _, md := range p.Metadata {
			switch md.Key {
			case "index":
				if n, err := strconv.Atoi(strings.TrimSpace(md.Value)); err == nil && n > 0 {
					plateID = n
				}
			case "printer_model_id":
				printerModelID = strings.TrimSpace(md.Value)
			case "nozzle_diameters":
				first := strings.Split(md.Value, ",")[0]
				if v, err := strconv.ParseFloat(strings.TrimSpace(first), 64); err == nil && isFinite(v) {
					nozzleMm = v
				}
			case "prediction":
				if n, err := strconv.Atoi(strings.TrimSpace(md.Value)); err == nil {
					predSec = n
				}
			case "weight":
				if v, err := strconv.ParseFloat(strings.TrimSpace(md.Value), 64); err == nil && isFinite(v) {
					weightG = round2(v)
				}
			case "support_used":
				supportUsed = strings.EqualFold(strings.TrimSpace(md.Value), "true") || md.Value == "1"
			}
		}
		filaments := make([]FilamentInfo, 0, len(p.Filaments))
		totalM := 0.0
		totalCm3 := 0.0
		for _, f := range p.Filaments {
			usedCm3 := 0.0
			if f.UsedM > 0 {
				usedCm3 = round2(f.UsedM * 100.0 * math.Pi * 0.0875 * 0.0875)
			}
			totalM += f.UsedM
			totalCm3 += usedCm3
			filaments = append(filaments, FilamentInfo{
				ID:      f.ID,
				Type:    f.Type,
				Color:   f.Color,
				UsedG:   round2(f.UsedG),
				UsedM:   round2(f.UsedM),
				UsedCm3: usedCm3,
			})
		}
		maxLayer := 0
		for _, lr := range p.LayerLists.List {
			for _, tok := range strings.Fields(lr.Ranges) {
				if n, err := strconv.Atoi(tok); err == nil && n+1 > maxLayer {
					maxLayer = n + 1
				}
			}
		}
		target := findOrAddPlate(plateID)
		if printerModelID != "" {
			target.PrinterModelID = printerModelID
			if target.PrinterModel == "" {
				target.PrinterModel = printerModelName(printerModelID)
			}
		}
		if nozzleMm > 0 {
			target.NozzleDiameterMm = nozzleMm
		}
		if predSec > 0 {
			target.EstimatedTimeSec = predSec
		}
		if weightG > 0 {
			target.EstimatedWeightG = weightG
		}
		if maxLayer > 0 {
			target.LayerCount = maxLayer
		}
		target.SupportUsed = supportUsed
		if totalM > 0 {
			target.TotalFilamentM = round2(totalM)
		}
		if totalCm3 > 0 {
			target.TotalFilamentCm3 = round2(totalCm3)
		}
		if len(filaments) > 0 {
			target.Filaments = filaments
		}

		if idx == 0 {
			if printerModelID != "" {
				meta.PrinterModelID = printerModelID
				if meta.PrinterModel == "" {
					meta.PrinterModel = printerModelName(printerModelID)
				}
			}
			if nozzleMm > 0 {
				meta.NozzleDiameterMm = nozzleMm
			}
			if predSec > 0 {
				meta.EstimatedTimeSec = predSec
			}
			if weightG > 0 {
				meta.EstimatedWeightG = weightG
			}
			if totalM > 0 {
				meta.TotalFilamentM = round2(totalM)
			}
			if totalCm3 > 0 {
				meta.TotalFilamentCm3 = round2(totalCm3)
			}
			if maxLayer > 0 {
				meta.LayerCount = maxLayer
			}
			if supportUsed {
				meta.SupportEnabled = true
			}
			if len(filaments) > 0 {
				meta.Filaments = filaments
			}
		}
	}
}

func jsonStrField(raw map[string]any, key string) string {
	if v, ok := raw[key].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

func jsonFloatField(raw map[string]any, key string) float64 {
	switch v := raw[key].(type) {
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && isFinite(f) {
			return f
		}
	case float64:
		if isFinite(v) {
			return v
		}
	}
	return 0
}

func jsonStrList(raw map[string]any, key string) []string {
	arr, ok := raw[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok {
			out = append(out, strings.TrimSpace(s))
		} else {
			out = append(out, "")
		}
	}
	return out
}

func jsonFloatAt(list []string, idx int) float64 {
	if idx < 0 || idx >= len(list) {
		return 0
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(list[idx]), 64)
	if err != nil || !isFinite(f) {
		return 0
	}
	return f
}

func parseProjectSettings(data []byte, meta *ThreeMFMetadata) {
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		return
	}
	if v := jsonStrField(raw, "printer_settings_id"); v != "" {
		meta.PrinterModel = v
	} else if v := jsonStrField(raw, "printer_model"); v != "" && meta.PrinterModel == "" {
		meta.PrinterModel = v
	}
	if v := jsonStrField(raw, "print_settings_id"); v != "" {
		meta.PrintProfile = v
	}
	if v := jsonStrField(raw, "curr_bed_type"); v != "" {
		meta.BedType = normalizeBedType(v)
	}
	if area := parsePrintableArea(jsonStrList(raw, "printable_area")); area != nil {
		h := jsonFloatField(raw, "printable_height")
		if h <= 0 || h > maxBedExtentMm {
			h = 250
		}
		meta.BedSizeMm = &[3]float64{area[0], area[1], round2(h)}
	}
	if f := jsonFloatField(raw, "layer_height"); f > 0 {
		meta.LayerHeightMm = f
	}
	if f := jsonFloatField(raw, "initial_layer_print_height"); f > 0 {
		meta.FirstLayerHeightMm = f
	}
	if v := jsonStrField(raw, "sparse_infill_density"); v != "" {
		meta.InfillDensity = v
	}
	if v := jsonStrField(raw, "sparse_infill_pattern"); v != "" {
		meta.InfillPattern = v
	}
	if n := int(math.Round(jsonFloatField(raw, "wall_loops"))); n > 0 {
		meta.WallLoops = n
	}
	if n := int(math.Round(jsonFloatField(raw, "top_shell_layers"))); n > 0 {
		meta.TopShellLayers = n
	}
	if n := int(math.Round(jsonFloatField(raw, "bottom_shell_layers"))); n > 0 {
		meta.BottomShellLayers = n
	}
	if v := jsonStrField(raw, "enable_support"); v == "1" || strings.EqualFold(v, "true") {
		meta.SupportEnabled = true
	}
	if v := jsonStrField(raw, "support_type"); v != "" {
		meta.SupportType = v
	}
	if v := jsonStrField(raw, "brim_type"); v != "" {
		meta.BrimType = v
	}
	if f := jsonFloatField(raw, "brim_width"); f > 0 {
		meta.BrimWidthMm = f
	}
	if meta.NozzleDiameterMm == 0 {
		if f := jsonFloatAt(jsonStrList(raw, "nozzle_diameter"), 0); f > 0 {
			meta.NozzleDiameterMm = f
		}
	}

	nozzleTemps := jsonStrList(raw, "nozzle_temperature")
	nozzleInitTemps := jsonStrList(raw, "nozzle_temperature_initial_layer")
	var bedTemps, bedInitTemps []string
	bedKey := strings.ToLower(meta.BedType)
	switch {
	case strings.Contains(bedKey, "textured"):
		bedTemps = jsonStrList(raw, "textured_plate_temp")
		bedInitTemps = jsonStrList(raw, "textured_plate_temp_initial_layer")
	case strings.Contains(bedKey, "supertack"):
		bedTemps = jsonStrList(raw, "supertack_plate_temp")
		bedInitTemps = jsonStrList(raw, "supertack_plate_temp_initial_layer")
	case strings.Contains(bedKey, "cool"):
		bedTemps = jsonStrList(raw, "cool_plate_temp")
		bedInitTemps = jsonStrList(raw, "cool_plate_temp_initial_layer")
	case strings.Contains(bedKey, "engineering"):
		bedTemps = jsonStrList(raw, "eng_plate_temp")
		bedInitTemps = jsonStrList(raw, "eng_plate_temp_initial_layer")
	default:
		bedTemps = jsonStrList(raw, "hot_plate_temp")
		bedInitTemps = jsonStrList(raw, "hot_plate_temp_initial_layer")
	}
	if len(bedTemps) == 0 {
		bedTemps = jsonStrList(raw, "textured_plate_temp")
	}
	if f := jsonFloatAt(nozzleTemps, 0); f > 0 {
		meta.NozzleTempC = f
	}
	if f := jsonFloatAt(nozzleInitTemps, 0); f > 0 {
		meta.NozzleTempInitialC = f
	}
	if f := jsonFloatAt(bedTemps, 0); f > 0 {
		meta.BedTempC = f
	}
	if f := jsonFloatAt(bedInitTemps, 0); f > 0 {
		meta.BedTempInitialC = f
	}

	colors := jsonStrList(raw, "filament_colour")
	types := jsonStrList(raw, "filament_type")
	vendors := jsonStrList(raw, "filament_vendor")
	profiles := jsonStrList(raw, "filament_settings_id")
	densities := jsonStrList(raw, "filament_density")
	costs := jsonStrList(raw, "filament_cost")

	if len(meta.Filaments) == 0 {
		for i, col := range colors {
			ft := "PLA"
			if i < len(types) && types[i] != "" {
				ft = types[i]
			}
			if col != "" {
				meta.Filaments = append(meta.Filaments, FilamentInfo{ID: i + 1, Type: ft, Color: col})
			}
		}
	}
	enrichFils := func(fils []FilamentInfo) float64 {
		totalCost := 0.0
		for i := range fils {
			idx := fils[i].ID - 1
			if idx < 0 || idx >= len(types) {
				idx = i
			}
			if idx < len(vendors) && vendors[idx] != "" && fils[i].Vendor == "" {
				fils[i].Vendor = vendors[idx]
			}
			if idx < len(profiles) && profiles[idx] != "" && fils[i].Profile == "" {
				fils[i].Profile = profiles[idx]
			}
			if d := jsonFloatAt(densities, idx); d > 0 && fils[i].DensityGcm3 == 0 {
				fils[i].DensityGcm3 = d
			}
			if c := jsonFloatAt(costs, idx); c > 0 && fils[i].CostPerKg == 0 {
				fils[i].CostPerKg = c
			}
			if nt := jsonFloatAt(nozzleTemps, idx); nt > 0 && fils[i].NozzleTempC == 0 {
				fils[i].NozzleTempC = nt
			}
			if bt := jsonFloatAt(bedTemps, idx); bt > 0 && fils[i].BedTempC == 0 {
				fils[i].BedTempC = bt
			}
			if fils[i].UsedG > 0 && fils[i].CostPerKg > 0 {
				fils[i].EstimatedCost = round2((fils[i].UsedG / 1000.0) * fils[i].CostPerKg)
				totalCost += fils[i].EstimatedCost
			}
		}
		return round2(totalCost)
	}
	if cost := enrichFils(meta.Filaments); cost > 0 {
		meta.EstimatedCost = cost
	}
	for i := range meta.Plates {
		enrichFils(meta.Plates[i].Filaments)
	}
}

func parsePlateJSONFallback(data []byte, meta *ThreeMFMetadata) {
	var pj struct {
		NozzleDiameter float64  `json:"nozzle_diameter"`
		BedType        string   `json:"bed_type"`
		FilamentColors []string `json:"filament_colors"`
	}
	if err := json.Unmarshal(data, &pj); err != nil {
		return
	}
	if meta.BedType == "" && pj.BedType != "" {
		meta.BedType = normalizeBedType(pj.BedType)
	}
	if meta.NozzleDiameterMm == 0 && pj.NozzleDiameter > 0 && isFinite(pj.NozzleDiameter) {
		meta.NozzleDiameterMm = round2(pj.NozzleDiameter)
	}
	if len(meta.Filaments) == 0 {
		for i, col := range pj.FilamentColors {
			if col != "" {
				meta.Filaments = append(meta.Filaments, FilamentInfo{ID: i + 1, Type: "Filament", Color: col})
			}
		}
	}
}

type companionCollector struct {
	rootDir        string
	realRoot       string
	root           *os.Root
	resolvedDirs   map[string]string
	items          map[string]int64
	verified       map[string]VerifiedCompanion
	readSeen       map[string]bool
	rejected       map[string]bool
	totalBytes     int64
	totalReadBytes int64
}

func newCompanionCollector(rootDir string) *companionCollector {
	realRoot, err := filepath.EvalSymlinks(rootDir)
	if err != nil {
		realRoot = ""
	}
	var root *os.Root
	if realRoot != "" {
		if r, err := os.OpenRoot(realRoot); err == nil {
			root = r
		}
	}
	return &companionCollector{
		rootDir:      rootDir,
		realRoot:     realRoot,
		root:         root,
		resolvedDirs: make(map[string]string),
		items:        make(map[string]int64),
		verified:     make(map[string]VerifiedCompanion),
		readSeen:     make(map[string]bool),
		rejected:     make(map[string]bool),
	}
}

func (cc *companionCollector) close() {
	if cc != nil && cc.root != nil {
		_ = cc.root.Close()
		cc.root = nil
	}
}

var errCompanionUnauthorized = errors.New("companion file is not authorized")

const maxRejectedCompanionRefs = 4096

func (cc *companionCollector) resolveRel(resolveDir, ref string) (string, string, bool) {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.HasPrefix(ref, "data:") || strings.Contains(ref, "://") || strings.HasPrefix(ref, "//") {
		return "", "", false
	}
	if unescaped, err := url.PathUnescape(ref); err == nil {
		ref = unescaped
	}
	clean := filepath.Clean(strings.ReplaceAll(ref, "\\", "/"))
	if filepath.IsAbs(clean) || cc.root == nil || cc.realRoot == "" {
		return "", "", false
	}
	realResolve, ok := cc.resolvedDirs[resolveDir]
	if !ok {
		realResolve = resolveDir
		if rr, err := filepath.EvalSymlinks(resolveDir); err == nil {
			realResolve = rr
		}
		cc.resolvedDirs[resolveDir] = realResolve
	}
	rel, err := filepath.Rel(cc.realRoot, filepath.Join(realResolve, clean))
	if err != nil || rel == "." || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", "", false
	}
	return rel, filepath.ToSlash(rel), true
}

func (cc *companionCollector) openVerifiedRel(rel, slashRel string) (VerifiedCompanion, *os.File, bool, error) {
	f, err := cc.root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return VerifiedCompanion{}, nil, false, nil
		}
		return VerifiedCompanion{}, nil, false, errCompanionUnauthorized
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return VerifiedCompanion{}, nil, false, errors.New("could not inspect companion file")
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return VerifiedCompanion{}, nil, false, errCompanionUnauthorized
	}
	if info.Size() > MaxCompanionFileBytes {
		_ = f.Close()
		return VerifiedCompanion{}, nil, false, fmt.Errorf("companion file exceeds %d MiB limit", MaxCompanionFileBytes>>20)
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		_ = f.Close()
		return VerifiedCompanion{}, nil, false, errors.New("could not inspect companion file identity")
	}
	vc := VerifiedCompanion{
		RelPath:   slashRel,
		AbsPath:   filepath.Join(cc.realRoot, filepath.FromSlash(slashRel)),
		Dev:       uint64(st.Dev),
		Ino:       uint64(st.Ino),
		Size:      info.Size(),
		ModTimeNs: info.ModTime().UnixNano(),
	}
	if prev, exists := cc.verified[slashRel]; exists {
		if prev.Dev != vc.Dev || prev.Ino != vc.Ino || prev.Size != vc.Size || prev.ModTimeNs != vc.ModTimeNs {
			_ = f.Close()
			return VerifiedCompanion{}, nil, false, errors.New("companion file changed during inspection")
		}
		return vc, f, true, nil
	}
	if len(cc.items) >= MaxCompanionsPerDoc || cc.totalBytes+info.Size() > MaxTotalCompanionBytes {
		_ = f.Close()
		return VerifiedCompanion{}, nil, false, errors.New("companion file budget exceeded")
	}
	cc.items[slashRel] = info.Size()
	cc.verified[slashRel] = vc
	cc.totalBytes += info.Size()
	return vc, f, true, nil
}

func (cc *companionCollector) add(resolveDir, ref string) (string, bool) {
	rel, slashRel, ok := cc.resolveRel(resolveDir, ref)
	if !ok {
		return "", false
	}
	if _, exists := cc.verified[slashRel]; exists {
		return slashRel, true
	}
	if cc.rejected[slashRel] || len(cc.rejected) >= maxRejectedCompanionRefs {
		return "", false
	}
	vc, f, found, err := cc.openVerifiedRel(rel, slashRel)
	if f != nil {
		_ = f.Close()
	}
	if err != nil || !found {
		cc.rejected[slashRel] = true
		return "", false
	}
	return vc.RelPath, true
}

func (cc *companionCollector) readAuthorized(resolveDir, ref string) (string, []byte, bool, error) {
	rel, slashRel, ok := cc.resolveRel(resolveDir, ref)
	if !ok {
		return "", nil, false, nil
	}
	if cc.readSeen[slashRel] {
		return slashRel, nil, false, nil
	}
	if cc.rejected[slashRel] || len(cc.rejected) >= maxRejectedCompanionRefs {
		return "", nil, false, nil
	}
	vc, f, found, err := cc.openVerifiedRel(rel, slashRel)
	if err != nil || !found || f == nil {
		if f != nil {
			_ = f.Close()
		}
		if err == nil || errors.Is(err, errCompanionUnauthorized) {
			cc.rejected[slashRel] = true
		}
		return "", nil, false, err
	}
	defer f.Close()
	if cc.totalReadBytes+vc.Size > MaxTotalCompanionBytes {
		return "", nil, false, errors.New("companion file budget exceeded")
	}
	cc.readSeen[slashRel] = true
	data, err := io.ReadAll(io.LimitReader(f, MaxCompanionFileBytes+1))
	if err != nil || int64(len(data)) > MaxCompanionFileBytes || int64(len(data)) != vc.Size {
		return "", nil, false, errors.New("companion file changed or exceeded size limit while reading")
	}
	cc.totalReadBytes += int64(len(data))
	return vc.RelPath, data, true, nil
}

func (cc *companionCollector) list() []string {
	out := make([]string, 0, len(cc.items))
	for rel := range cc.items {
		out = append(out, rel)
	}
	sort.Strings(out)
	return out
}

func (cc *companionCollector) verifiedList() []VerifiedCompanion {
	out := make([]VerifiedCompanion, 0, len(cc.verified))
	for _, vc := range cc.verified {
		out = append(out, vc)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].RelPath < out[j].RelPath })
	return out
}

func inspectOBJ(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	baseDir := filepath.Dir(path)
	var verts []vec3
	acc := newMeshAccum(true)
	companions := newCompanionCollector(baseDir)
	defer companions.close()
	type objSection struct {
		name      string
		fromDecl  bool
		geomType  string
		hasVerts  bool
		triangles int
	}
	objects := []*objSection{{name: "", fromDecl: false}}
	curObj := objects[0]

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		switch fields[0] {
		case "v":
			if len(fields) >= 4 {
				x, e1 := strconv.ParseFloat(fields[1], 64)
				y, e2 := strconv.ParseFloat(fields[2], 64)
				z, e3 := strconv.ParseFloat(fields[3], 64)
				if e1 != nil || e2 != nil || e3 != nil || !isFinite(x) || !isFinite(y) || !isFinite(z) {
					return errors.New("OBJ contains invalid or non-finite vertex coordinates")
				}
				v := vec3{x, y, z}
				verts = append(verts, v)
				if err := acc.expand(v); err != nil {
					return err
				}
			}
		case "o", "g":
			name := ""
			if len(line) > 1 {
				name = strings.TrimSpace(line[1:])
			}
			if !curObj.fromDecl {
				curObj.name = name
				curObj.fromDecl = true
			} else {
				curObj = &objSection{name: name, fromDecl: true}
				objects = append(objects, curObj)
			}
		case "mtllib":
			if len(fields) >= 2 {
				mtlRef := strings.TrimSpace(strings.TrimPrefix(line, "mtllib"))
				rel, rawMTL, ok, readErr := companions.readAuthorized(baseDir, mtlRef)
				if readErr != nil && !errors.Is(readErr, errCompanionUnauthorized) {
					return readErr
				}
				if ok {
					rem := maxOBJMaterials - len(s.Materials)
					if rem > 0 {
						mats := collectMTLTexturesBytes(filepath.Dir(filepath.Join(baseDir, filepath.FromSlash(rel))), rawMTL, companions, rem)
						s.Materials = append(s.Materials, mats...)
					}
				}
			}
		case "l":
			if len(fields) >= 3 {
				curObj.geomType = "Line"
				curObj.hasVerts = true
			}
		case "p":
			if len(fields) >= 2 {
				curObj.geomType = "Points"
				curObj.hasVerts = true
			}
		case "f":
			if len(fields) >= 4 {
				idxs := make([]int, 0, len(fields)-1)
				for _, tok := range fields[1:] {
					vStr := strings.Split(tok, "/")[0]
					idx, err := strconv.Atoi(vStr)
					if err != nil {
						continue
					}
					if idx < 0 {
						idx = len(verts) + idx
					} else {
						idx--
					}
					if idx >= 0 && idx < len(verts) {
						idxs = append(idxs, idx)
					}
				}
				if len(idxs) >= 3 {
					curObj.hasVerts = true
					for i := 1; i+1 < len(idxs); i++ {
						if err := acc.addTri(verts[idxs[0]], verts[idxs[i]], verts[idxs[i+1]]); err != nil {
							return err
						}
						curObj.triangles++
					}
				}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	s.Vertices = len(verts)
	if err := acc.finalizeInto(s); err != nil {
		return err
	}
	partIdx := 0
	for _, obj := range objects {
		if !obj.hasVerts || obj.geomType != "" {
			continue
		}
		displayName := obj.name
		if displayName == "" {
			displayName = fmt.Sprintf("Mesh %d", partIdx+1)
		}
		s.Parts = append(s.Parts, PartSummary{ID: fmt.Sprintf("obj-%d", partIdx), Name: displayName, Triangles: obj.triangles})
		partIdx++
	}
	s.Companions = companions.list()
	s.VerifiedCompanions = companions.verifiedList()
	return nil
}

func collectMTLTexturesBytes(mtlDir string, rawMTL []byte, companions *companionCollector, maxMats int) []MaterialSummary {
	scanner := bufio.NewScanner(bytes.NewReader(rawMTL))
	scanner.Buffer(make([]byte, 16*1024), 1<<20)
	var mats []MaterialSummary
	var cur *MaterialSummary
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		lower := strings.ToLower(fields[0])
		switch {
		case lower == "newmtl" && len(fields) >= 2:
			if len(mats) >= maxMats {
				cur = nil
				continue
			}
			name := strings.TrimSpace(strings.TrimPrefix(line, fields[0]))
			if len(name) > maxMaterialNameBytes {
				name = name[:maxMaterialNameBytes]
			}
			mats = append(mats, MaterialSummary{Name: name})
			cur = &mats[len(mats)-1]
		case lower == "kd" && len(fields) >= 4 && cur != nil:
			r, e1 := strconv.ParseFloat(fields[1], 64)
			g, e2 := strconv.ParseFloat(fields[2], 64)
			b, e3 := strconv.ParseFloat(fields[3], 64)
			if e1 == nil && e2 == nil && e3 == nil {
				clamp := func(v float64) int {
					if v < 0 {
						return 0
					}
					if v > 1 {
						return 255
					}
					return int(math.Round(v * 255))
				}
				cur.Color = fmt.Sprintf("#%02X%02X%02X", clamp(r), clamp(g), clamp(b))
			}
		case strings.HasPrefix(lower, "map_") || lower == "bump" || lower == "disp":
			if len(fields) >= 2 {
				companions.add(mtlDir, fields[len(fields)-1])
				if cur != nil {
					cur.Textured = true
				}
			}
		}
	}
	return mats
}

type mat4 [16]float64

func identityMat4() mat4 {
	return mat4{
		1, 0, 0, 0,
		0, 1, 0, 0,
		0, 0, 1, 0,
		0, 0, 0, 1,
	}
}

func mulMat4(a, b mat4) mat4 {
	var r mat4
	for col := 0; col < 4; col++ {
		for row := 0; row < 4; row++ {
			r[col*4+row] =
				a[0*4+row]*b[col*4+0] +
					a[1*4+row]*b[col*4+1] +
					a[2*4+row]*b[col*4+2] +
					a[3*4+row]*b[col*4+3]
		}
	}
	return r
}

func applyMat4(m mat4, v vec3) vec3 {
	return vec3{
		m[0]*v[0] + m[4]*v[1] + m[8]*v[2] + m[12],
		m[1]*v[0] + m[5]*v[1] + m[9]*v[2] + m[13],
		m[2]*v[0] + m[6]*v[1] + m[10]*v[2] + m[14],
	}
}

func trsMat4(t, r, sc []float64) (mat4, error) {
	tx, ty, tz := 0.0, 0.0, 0.0
	if len(t) == 3 {
		tx, ty, tz = t[0], t[1], t[2]
	}
	qx, qy, qz, qw := 0.0, 0.0, 0.0, 1.0
	if len(r) == 4 {
		qx, qy, qz, qw = r[0], r[1], r[2], r[3]
	}
	sx, sy, sz := 1.0, 1.0, 1.0
	if len(sc) == 3 {
		sx, sy, sz = sc[0], sc[1], sc[2]
	}
	for _, val := range []float64{tx, ty, tz, qx, qy, qz, qw, sx, sy, sz} {
		if !isFinite(val) {
			return identityMat4(), errors.New("glTF node contains non-finite transform")
		}
	}
	x2, y2, z2 := qx+qx, qy+qy, qz+qz
	xx, xy, xz := qx*x2, qx*y2, qx*z2
	yy, yz, zz := qy*y2, qy*z2, qz*z2
	wx, wy, wz := qw*x2, qw*y2, qw*z2

	return mat4{
		(1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
		(xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
		(xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
		tx, ty, tz, 1,
	}, nil
}

type gltfNode struct {
	Name        string    `json:"name"`
	Children    []int     `json:"children"`
	Mesh        *int      `json:"mesh"`
	Skin        *int      `json:"skin"`
	Matrix      []float64 `json:"matrix"`
	Translation []float64 `json:"translation"`
	Rotation    []float64 `json:"rotation"`
	Scale       []float64 `json:"scale"`
}

type gltfDoc struct {
	Scene  *int `json:"scene"`
	Scenes []struct {
		Nodes []int `json:"nodes"`
	} `json:"scenes"`
	Nodes  []gltfNode `json:"nodes"`
	Meshes []struct {
		Name       string `json:"name"`
		Primitives []struct {
			Attributes map[string]int `json:"attributes"`
			Indices    *int           `json:"indices"`
			Mode       *int           `json:"mode"`
			Targets    []any          `json:"targets"`
		} `json:"primitives"`
	} `json:"meshes"`
	Accessors []struct {
		Count int       `json:"count"`
		Min   []float64 `json:"min"`
		Max   []float64 `json:"max"`
	} `json:"accessors"`
	Buffers []struct {
		URI string `json:"uri"`
	} `json:"buffers"`
	Images []struct {
		URI string `json:"uri"`
	} `json:"images"`
	Animations         []any    `json:"animations"`
	ExtensionsUsed     []string `json:"extensionsUsed"`
	ExtensionsRequired []string `json:"extensionsRequired"`
}

func inspectGLB(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var header [12]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return errors.New("GLB header truncated")
	}
	if binary.LittleEndian.Uint32(header[0:4]) != 0x46546C67 {
		return errors.New("invalid GLB magic header")
	}
	var chunkHdr [8]byte
	if _, err := io.ReadFull(f, chunkHdr[:]); err != nil {
		return errors.New("GLB JSON chunk header truncated")
	}
	chunkLen := binary.LittleEndian.Uint32(chunkHdr[0:4])
	chunkType := binary.LittleEndian.Uint32(chunkHdr[4:8])
	if chunkType != 0x4E4F534A || chunkLen > 32<<20 {
		return errors.New("invalid GLB JSON chunk")
	}
	jsonBytes := make([]byte, chunkLen)
	if _, err := io.ReadFull(f, jsonBytes); err != nil {
		return err
	}
	return populateGLTFMetadata(jsonBytes, "", s)
}

func inspectGLTF(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return populateGLTFMetadata(data, filepath.Dir(path), s)
}

func gltfPrimitiveTriangles(mode *int, elemCount int) int {
	m := 4
	if mode != nil {
		m = *mode
	}
	switch m {
	case 4:
		return elemCount / 3
	case 5, 6:
		if elemCount >= 3 {
			return elemCount - 2
		}
		return 0
	default:
		return 0
	}
}

func populateGLTFMetadata(jsonBytes []byte, baseDir string, s *Summary) error {
	var doc gltfDoc
	if err := json.Unmarshal(jsonBytes, &doc); err != nil {
		return fmt.Errorf("invalid glTF JSON: %w", err)
	}
	s.Animations = len(doc.Animations)
	acc := newMeshAccum(false)
	totalVerts := 0
	totalTris := 0
	boundsReliable := true

	for _, ext := range append(append([]string(nil), doc.ExtensionsUsed...), doc.ExtensionsRequired...) {
		if ext == "KHR_draco_mesh_compression" || ext == "EXT_meshopt_compression" {
			boundsReliable = false
		}
	}

	visitCount := 0
	partIdx := 0

	addMeshInstance := func(meshIdx int, world mat4, nodeName string, hasSkin bool) error {
		if meshIdx < 0 || meshIdx >= len(doc.Meshes) {
			return nil
		}
		if hasSkin {
			boundsReliable = false
		}
		mesh := doc.Meshes[meshIdx]
		meshTris := 0
		for _, prim := range mesh.Primitives {
			if len(prim.Targets) > 0 {
				boundsReliable = false
			}
			posIdx, ok := prim.Attributes["POSITION"]
			if !ok || posIdx < 0 || posIdx >= len(doc.Accessors) {
				boundsReliable = false
				continue
			}
			a := doc.Accessors[posIdx]
			totalVerts += a.Count
			if len(a.Min) == 3 && len(a.Max) == 3 {
				for _, val := range append(append([]float64(nil), a.Min...), a.Max...) {
					if !isFinite(val) {
						return errors.New("glTF accessor contains non-finite bounds")
					}
				}
				xs := [2]float64{a.Min[0], a.Max[0]}
				ys := [2]float64{a.Min[1], a.Max[1]}
				zs := [2]float64{a.Min[2], a.Max[2]}
				for _, x := range xs {
					for _, y := range ys {
						for _, z := range zs {
							p := applyMat4(world, vec3{x, y, z})
							// glTF 2.0 linear unit is 1 meter = 1000 mm.
							if err := acc.expand(vec3{p[0] * 1000.0, p[1] * 1000.0, p[2] * 1000.0}); err != nil {
								return err
							}
						}
					}
				}
			} else {
				boundsReliable = false
			}
			elemCount := a.Count
			if prim.Indices != nil && *prim.Indices >= 0 && *prim.Indices < len(doc.Accessors) {
				elemCount = doc.Accessors[*prim.Indices].Count
			}
			pt := gltfPrimitiveTriangles(prim.Mode, elemCount)
			meshTris += pt
			name := mesh.Name
			if name == "" {
				name = nodeName
			}
			if name == "" {
				name = fmt.Sprintf("Mesh %d", partIdx+1)
			}
			s.Parts = append(s.Parts, PartSummary{ID: fmt.Sprintf("gltf-%d", partIdx), Name: name, Triangles: pt})
			partIdx++
		}
		totalTris += meshTris
		return nil
	}

	var walkNode func(nodeIdx int, parent mat4, stack map[int]bool) error
	walkNode = func(nodeIdx int, parent mat4, stack map[int]bool) error {
		if nodeIdx < 0 || nodeIdx >= len(doc.Nodes) {
			return nil
		}
		if stack[nodeIdx] {
			return errors.New("glTF node hierarchy cycle detected")
		}
		visitCount++
		if visitCount > maxGLTFNodeVisits {
			return errors.New("glTF scene exceeds node visit budget")
		}
		stack[nodeIdx] = true
		defer delete(stack, nodeIdx)

		n := doc.Nodes[nodeIdx]
		var local mat4
		var err error
		if len(n.Matrix) == 16 {
			for i := 0; i < 16; i++ {
				if !isFinite(n.Matrix[i]) {
					return errors.New("glTF node matrix contains non-finite values")
				}
				local[i] = n.Matrix[i]
			}
		} else {
			local, err = trsMat4(n.Translation, n.Rotation, n.Scale)
			if err != nil {
				return err
			}
		}
		world := mulMat4(parent, local)
		if n.Mesh != nil {
			if err := addMeshInstance(*n.Mesh, world, n.Name, n.Skin != nil); err != nil {
				return err
			}
		}
		for _, child := range n.Children {
			if err := walkNode(child, world, stack); err != nil {
				return err
			}
		}
		return nil
	}

	if len(doc.Scenes) > 0 {
		sceneIdx := 0
		if doc.Scene != nil && *doc.Scene >= 0 && *doc.Scene < len(doc.Scenes) {
			sceneIdx = *doc.Scene
		}
		for _, rootIdx := range doc.Scenes[sceneIdx].Nodes {
			if err := walkNode(rootIdx, identityMat4(), make(map[int]bool)); err != nil {
				return err
			}
		}
	} else if len(doc.Nodes) > 0 {
		for idx := range doc.Nodes {
			if doc.Nodes[idx].Mesh != nil {
				if err := walkNode(idx, identityMat4(), make(map[int]bool)); err != nil {
					return err
				}
			}
		}
	} else {
		for idx := range doc.Meshes {
			if err := addMeshInstance(idx, identityMat4(), "", false); err != nil {
				return err
			}
		}
	}

	s.Vertices = totalVerts
	s.Triangles = totalTris
	if acc.hasVerts && boundsReliable {
		bbox := [6]float64{
			round3(acc.min[0]), round3(acc.min[1]), round3(acc.min[2]),
			round3(acc.max[0]), round3(acc.max[1]), round3(acc.max[2]),
		}
		dims := [3]float64{
			round2(acc.max[0] - acc.min[0]),
			round2(acc.max[1] - acc.min[1]),
			round2(acc.max[2] - acc.min[2]),
		}
		s.BBox = &bbox
		s.DimensionsMm = &dims
	} else if !boundsReliable {
		s.Provisional = true
	}

	if baseDir != "" {
		companions := newCompanionCollector(baseDir)
		defer companions.close()
		for _, b := range doc.Buffers {
			companions.add(baseDir, b.URI)
		}
		for _, img := range doc.Images {
			companions.add(baseDir, img.URI)
		}
		s.Companions = companions.list()
		s.VerifiedCompanions = companions.verifiedList()
	}
	return nil
}

func inspectPLY(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	reader := bufio.NewReader(f)
	first, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(first) != "ply" {
		return errors.New("invalid PLY header")
	}

	isASCII := false
	hasFormat := false
	vertCount := 0
	faceCount := 0
	curElement := ""
	hasColor := false
	xIdx, yIdx, zIdx := -1, -1, -1
	vertPropIdx := 0

	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return errors.New("unterminated PLY header")
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "end_header" {
			break
		}
		fields := strings.Fields(trimmed)
		if len(fields) == 0 || fields[0] == "comment" || fields[0] == "obj_info" {
			continue
		}
		switch fields[0] {
		case "format":
			if len(fields) >= 2 {
				hasFormat = true
				if fields[1] == "ascii" {
					isASCII = true
				}
			}
		case "element":
			curElement = ""
			if len(fields) >= 3 {
				n, convErr := strconv.Atoi(fields[2])
				if convErr != nil || n < 0 {
					return errors.New("invalid PLY element count")
				}
				curElement = fields[1]
				if fields[1] == "vertex" {
					vertCount = n
					vertPropIdx = 0
				} else if fields[1] == "face" {
					faceCount = n
				}
			}
		case "property":
			if curElement == "vertex" && len(fields) >= 3 {
				if fields[1] == "list" {
					vertPropIdx++
					continue
				}
				prop := strings.ToLower(fields[len(fields)-1])
				switch prop {
				case "x":
					xIdx = vertPropIdx
				case "y":
					yIdx = vertPropIdx
				case "z":
					zIdx = vertPropIdx
				case "red", "r", "diffuse_red":
					hasColor = true
				}
				vertPropIdx++
			}
		}
	}
	if !hasFormat {
		return errors.New("PLY header missing format declaration")
	}
	if vertCount > 0 && (xIdx < 0 || yIdx < 0 || zIdx < 0) {
		return errors.New("PLY vertex element missing x/y/z properties")
	}

	s.Vertices = vertCount
	s.PointCloud = faceCount == 0 && vertCount > 0
	s.HasVertexColors = hasColor

	if isASCII && vertCount > 0 && vertCount <= 500000 {
		acc := newMeshAccum(faceCount > 0)
		verts := make([]vec3, 0, vertCount)
		minCols := maxInt(xIdx, maxInt(yIdx, zIdx)) + 1
		for i := 0; i < vertCount; i++ {
			line, err := reader.ReadString('\n')
			if err != nil && len(line) == 0 {
				break
			}
			fields := strings.Fields(line)
			if len(fields) < minCols {
				return errors.New("PLY vertex line has fewer columns than declared")
			}
			x, e1 := strconv.ParseFloat(fields[xIdx], 64)
			y, e2 := strconv.ParseFloat(fields[yIdx], 64)
			z, e3 := strconv.ParseFloat(fields[zIdx], 64)
			if e1 != nil || e2 != nil || e3 != nil || !isFinite(x) || !isFinite(y) || !isFinite(z) {
				return errors.New("PLY contains invalid or non-finite vertex coordinates")
			}
			v := vec3{x, y, z}
			verts = append(verts, v)
			if err := acc.expand(v); err != nil {
				return err
			}
		}
		for i := 0; i < faceCount; i++ {
			line, err := reader.ReadString('\n')
			if err != nil && len(line) == 0 {
				break
			}
			fields := strings.Fields(line)
			if len(fields) < 4 {
				continue
			}
			cnt, err := strconv.Atoi(fields[0])
			if err != nil || cnt < 3 || len(fields) < cnt+1 {
				continue
			}
			i0, err0 := strconv.Atoi(fields[1])
			if err0 != nil || i0 < 0 || i0 >= len(verts) {
				continue
			}
			for j := 2; j < cnt; j++ {
				ia, e1 := strconv.Atoi(fields[j])
				ib, e2 := strconv.Atoi(fields[j+1])
				if e1 == nil && e2 == nil && ia >= 0 && ia < len(verts) && ib >= 0 && ib < len(verts) {
					if err := acc.addTri(verts[i0], verts[ia], verts[ib]); err != nil {
						return err
					}
				}
			}
		}
		return acc.finalizeInto(s)
	}

	if s.PointCloud {
		s.Manifold = &ManifoldReport{Status: "inapplicable", Checked: false, Reason: "point_cloud"}
	} else {
		s.Provisional = true
		s.Manifold = &ManifoldReport{Status: "unchecked", Checked: false, Reason: "binary_or_large_ply"}
	}
	return nil
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

var (
	reStepSchema  = regexp.MustCompile(`FILE_SCHEMA\s*\(\s*\(\s*'([^']+)'`)
	reStepProduct = regexp.MustCompile(`PRODUCT\s*\(\s*'([^']*)'\s*,\s*'([^']*)'`)
	reStepSolid   = regexp.MustCompile(`MANIFOLD_SOLID_BREP\s*\(`)
)

func validateIGES(r io.Reader) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 1<<20)
	seen := make(map[byte]bool)
	lines := 0
	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if len(line) == 0 {
			continue
		}
		if len(line) != 80 {
			return errors.New("invalid IGES record length (expected 80-column records)")
		}
		sec := line[72]
		switch sec {
		case 'S', 'G', 'D', 'P', 'T':
			seen[sec] = true
		default:
			return errors.New("invalid IGES section marker")
		}
		seq := strings.TrimSpace(line[73:80])
		if seq == "" {
			return errors.New("missing IGES record sequence number")
		}
		if _, err := strconv.Atoi(seq); err != nil {
			return errors.New("invalid IGES record sequence number")
		}
		lines++
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	if lines < 5 || !seen['S'] || !seen['G'] || !seen['T'] {
		return errors.New("invalid IGES file: missing required Start/Global/Terminate sections")
	}
	return nil
}

func inspectCADText(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	cad := &CADMetadata{Provisional: true}
	s.Provisional = true
	if s.Format == "step" {
		data, err := io.ReadAll(io.LimitReader(f, maxInspectFileBytes+1))
		if err != nil {
			return err
		}
		if int64(len(data)) > maxInspectFileBytes {
			return errors.New("STEP file exceeds inspection size limit")
		}
		text := string(data)
		if !strings.Contains(text, "ISO-10303-21") {
			return errors.New("file does not contain ISO-10303-21 STEP header")
		}
		if m := reStepSchema.FindStringSubmatch(text); len(m) > 1 {
			cad.Schema = strings.TrimSpace(m[1])
		}
		seen := make(map[string]bool)
		for _, m := range reStepProduct.FindAllStringSubmatch(text, 64) {
			name := strings.TrimSpace(m[2])
			if name == "" {
				name = strings.TrimSpace(m[1])
			}
			if name != "" && !seen[name] {
				seen[name] = true
				cad.ProductNames = append(cad.ProductNames, name)
			}
		}
		cad.SolidCount = len(reStepSolid.FindAllStringIndex(text, -1))
	} else {
		if err := validateIGES(io.LimitReader(f, maxInspectFileBytes)); err != nil {
			return err
		}
		cad.Schema = "IGES"
	}
	s.CAD = cad
	return nil
}
