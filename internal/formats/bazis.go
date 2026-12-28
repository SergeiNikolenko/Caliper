package formats

import (
	"bytes"
	"encoding/csv"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode"
)

type FurniturePanelSummary struct {
	ID          string     `json:"id"`
	Name        string     `json:"name"`
	Block       string     `json:"block,omitempty"`
	Orientation string     `json:"orientation"`
	MinMm       [3]float64 `json:"minMm"`
	MaxMm       [3]float64 `json:"maxMm"`
	LengthMm    float64    `json:"lengthMm"`
	WidthMm     float64    `json:"widthMm"`
	ThicknessMm float64    `json:"thicknessMm"`
	Material    string     `json:"material,omitempty"`
	Color       string     `json:"color,omitempty"`
	Grain       string     `json:"grain,omitempty"`
	EdgeBanding string     `json:"edgeBanding,omitempty"`
	EdgeSides   int        `json:"edgeSides,omitempty"`
	EdgeLengthM float64    `json:"edgeLengthM,omitempty"`
	AreaM2      float64    `json:"areaM2"`
	Note        string     `json:"note,omitempty"`
}

type EdgeBandingSummary struct {
	Spec        string  `json:"spec"`
	TotalMeters float64 `json:"totalMeters"`
	PanelCount  int     `json:"panelCount"`
}

type HardwareSummary struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
	Note  string `json:"note,omitempty"`
}

type FurnitureMetadata struct {
	Source             string                  `json:"source"`
	ProjectName        string                  `json:"projectName,omitempty"`
	DefaultThicknessMm float64                 `json:"defaultThicknessMm,omitempty"`
	PanelCount         int                     `json:"panelCount"`
	TotalAreaM2        float64                 `json:"totalAreaM2"`
	EstimatedSheets    float64                 `json:"estimatedSheets,omitempty"`
	SheetFormatMm      string                  `json:"sheetFormatMm,omitempty"`
	TotalEdgeBandingM  float64                 `json:"totalEdgeBandingM,omitempty"`
	CompanionCutlist   string                  `json:"companionCutlist,omitempty"`
	Blocks             []string                `json:"blocks,omitempty"`
	EdgeBandings       []EdgeBandingSummary    `json:"edgeBandings,omitempty"`
	Hardware           []HardwareSummary       `json:"hardware,omitempty"`
	Panels             []FurniturePanelSummary `json:"panels,omitempty"`
}

const standardSheetAreaM2 = 2.8 * 2.07

func guessDecorColor(material string) (string, bool) {
	low := strings.ToLower(material)
	switch {
	case strings.Contains(low, "дуб") || strings.Contains(low, "oak"):
		return "#C59B6D", true
	case strings.Contains(low, "орех") || strings.Contains(low, "walnut"):
		return "#7A5438", true
	case strings.Contains(low, "ясень") || strings.Contains(low, "ash"):
		return "#D8C3A5", true
	case strings.Contains(low, "сосн") || strings.Contains(low, "берёз") || strings.Contains(low, "берез") || strings.Contains(low, "бук") || strings.Contains(low, "pine") || strings.Contains(low, "birch") || strings.Contains(low, "beech"):
		return "#D9B98B", true
	case strings.Contains(low, "венге") || strings.Contains(low, "wenge"):
		return "#47342B", true
	case strings.Contains(low, "бел") || strings.Contains(low, "white"):
		return "#F2F1ED", false
	case strings.Contains(low, "графит") || strings.Contains(low, "антрацит") || strings.Contains(low, "graphite") || strings.Contains(low, "anthracite"):
		return "#4A4E54", false
	case strings.Contains(low, "черн") || strings.Contains(low, "чёрн") || strings.Contains(low, "black"):
		return "#2A2C30", false
	case strings.Contains(low, "кашемир") || strings.Contains(low, "беж") || strings.Contains(low, "cashmere") || strings.Contains(low, "beige") || strings.Contains(low, "крем"):
		return "#D9CFC1", false
	case strings.Contains(low, "сер") || strings.Contains(low, "grey") || strings.Contains(low, "gray"):
		return "#A6AAB0", false
	case strings.Contains(low, "шалф") || strings.Contains(low, "зел") || strings.Contains(low, "sage") || strings.Contains(low, "green"):
		return "#8FA696", false
	case strings.Contains(low, "син") || strings.Contains(low, "blue") || strings.Contains(low, "индиго"):
		return "#5C7691", false
	case strings.Contains(low, "стекл") || strings.Contains(low, "зеркал") || strings.Contains(low, "glass") || strings.Contains(low, "mirror"):
		return "#BFD7E3", false
	case strings.Contains(low, "хдф") || strings.Contains(low, "двп") || strings.Contains(low, "hdf"):
		return "#D6CEBF", false
	default:
		return "#D8D5CE", false
	}
}

func inferEdgeSides(spec string) int {
	low := strings.ToLower(strings.TrimSpace(spec))
	if low == "" || low == "-" || low == "нет" || low == "none" || low == "0" {
		return 0
	}
	if strings.Contains(low, "по 4") || strings.Contains(low, "4 сторон") || strings.Contains(low, "4-м") || strings.Contains(low, "периметр") || strings.Contains(low, "кругом") || strings.Contains(low, "all 4") {
		return 4
	}
	if strings.Contains(low, "по 3") || strings.Contains(low, "3 сторон") {
		return 3
	}
	if strings.Contains(low, "по 2") || strings.Contains(low, "2 сторон") {
		return 2
	}
	if strings.Contains(low, "по 1") || strings.Contains(low, "1 сторон") || strings.Contains(low, "лицев") {
		return 1
	}
	return 4
}

func computeEdgeLengthM(lengthMm, widthMm float64, sides int) float64 {
	switch sides {
	case 4:
		return round3(2.0 * (lengthMm + widthMm) / 1000.0)
	case 3:
		return round3((2.0*lengthMm + widthMm) / 1000.0)
	case 2:
		return round3(2.0 * lengthMm / 1000.0)
	case 1:
		return round3(lengthMm / 1000.0)
	default:
		return 0
	}
}

func inferGrain(material string) string {
	low := strings.ToLower(material)
	if strings.Contains(low, "вдоль высоты") || strings.Contains(low, "(б)") || strings.Contains(low, "вдоль б") || strings.Contains(low, "vertical") {
		return "along-B"
	}
	if strings.Contains(low, "вдоль длины") || strings.Contains(low, "(а)") || strings.Contains(low, "вдоль а") || strings.Contains(low, "horizontal") {
		return "along-A"
	}
	if _, wood := guessDecorColor(material); wood {
		return "along-A"
	}
	return ""
}

type cutlistRow struct {
	Name        string
	DimA        float64
	DimB        float64
	Qty         int
	ThicknessMm float64
	Decor       string
	EdgeBanding string
	Note        string
}

func parseFurnitureCSVBytes(data []byte) ([]cutlistRow, error) {
	if len(data) > maxBazisSourceBytes {
		return nil, fmt.Errorf("cutlist CSV exceeds %d MiB size limit", maxBazisSourceBytes>>20)
	}
	text := strings.TrimPrefix(string(data), "\xef\xbb\xbf")
	firstLine := text
	if idx := strings.IndexByte(firstLine, '\n'); idx >= 0 {
		firstLine = firstLine[:idx]
	}
	sep := ','
	if strings.Count(firstLine, ";") >= strings.Count(firstLine, ",") && strings.Contains(firstLine, ";") {
		sep = ';'
	} else if strings.Count(firstLine, "\t") > strings.Count(firstLine, ",") {
		sep = '\t'
	}

	r := csv.NewReader(strings.NewReader(text))
	r.Comma = sep
	r.FieldsPerRecord = -1
	r.LazyQuotes = true
	records, err := r.ReadAll()
	if err != nil {
		return nil, err
	}
	if len(records) < 2 {
		return nil, errors.New("CSV has no data rows")
	}

	headerIdx := -1
	colName, colA, colB, colQty, colThick, colDecor, colEdge, colNote := -1, -1, -1, -1, -1, -1, -1, -1
	for rowIdx := 0; rowIdx < min(len(records), 6); rowIdx++ {
		cName, cA, cB, cQty, cThick, cDecor, cEdge, cNote := -1, -1, -1, -1, -1, -1, -1, -1
		for i, raw := range records[rowIdx] {
			h := strings.ToLower(strings.TrimSpace(raw))
			switch {
			case cName < 0 && (strings.Contains(h, "детал") || strings.Contains(h, "панел") || strings.Contains(h, "наимен") || h == "name" || h == "part" || h == "panel"):
				cName = i
			case cA < 0 && (strings.HasPrefix(h, "а ") || h == "а" || strings.Contains(h, "длина") || strings.Contains(h, "length") || h == "l" || h == "x"):
				cA = i
			case cB < 0 && (strings.HasPrefix(h, "б ") || h == "б" || strings.Contains(h, "ширина") || strings.Contains(h, "высота") || strings.Contains(h, "width") || h == "w" || h == "y"):
				cB = i
			case cQty < 0 && (strings.Contains(h, "колич") || strings.Contains(h, "кол-во") || h == "шт" || strings.Contains(h, "qty") || strings.Contains(h, "count")):
				cQty = i
			case cThick < 0 && (strings.Contains(h, "толщин") || strings.Contains(h, "thick") || h == "t" || h == "s"):
				cThick = i
			case cDecor < 0 && (strings.Contains(h, "декор") || strings.Contains(h, "материал") || strings.Contains(h, "цвет") || strings.Contains(h, "material") || strings.Contains(h, "decor")):
				cDecor = i
			case cEdge < 0 && (strings.Contains(h, "кром") || strings.Contains(h, "edge") || strings.Contains(h, "band")):
				cEdge = i
			case cNote < 0 && (strings.Contains(h, "примеч") || strings.Contains(h, "коммент") || strings.Contains(h, "note")):
				cNote = i
			}
		}
		if cName >= 0 && cA >= 0 && cB >= 0 && (cThick >= 0 || cDecor >= 0 || cEdge >= 0) {
			headerIdx = rowIdx
			colName, colA, colB, colQty, colThick, colDecor, colEdge, colNote = cName, cA, cB, cQty, cThick, cDecor, cEdge, cNote
			break
		}
	}
	if headerIdx < 0 {
		return nil, errNotCutlistCSV
	}

	parseNum := func(s string) float64 {
		s = strings.TrimSpace(strings.ReplaceAll(s, ",", "."))
		s = strings.TrimSuffix(strings.TrimSuffix(s, "мм"), "mm")
		v, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
		if err != nil || !isFinite(v) {
			return 0
		}
		return v
	}

	var rows []cutlistRow
	expandedPanels := 0
	expandedBytes := 0
	for _, rec := range records[headerIdx+1:] {
		if len(rows) >= maxBazisCSVRows {
			return nil, fmt.Errorf("cutlist CSV exceeds maximum row limit (%d)", maxBazisCSVRows)
		}
		get := func(idx int) string {
			if idx < 0 || idx >= len(rec) {
				return ""
			}
			return strings.TrimSpace(rec[idx])
		}
		name := get(colName)
		a := parseNum(get(colA))
		b := parseNum(get(colB))
		if name == "" || a <= 0 || b <= 0 {
			continue
		}
		qty := 1
		if colQty >= 0 {
			rawQty := get(colQty)
			if rawQty != "" {
				q := int(math.Round(parseNum(rawQty)))
				if q <= 0 || q > maxBazisPanelQty {
					return nil, fmt.Errorf("cutlist panel quantity %d exceeds allowed range 1..%d", q, maxBazisPanelQty)
				}
				qty = q
			}
		}
		expandedPanels += qty
		if expandedPanels > maxBazisPanels {
			return nil, fmt.Errorf("cutlist CSV exceeds maximum expanded panel limit (%d)", maxBazisPanels)
		}
		thick := 16.0
		if colThick >= 0 {
			if t := parseNum(get(colThick)); t > 0 && t <= 200 {
				thick = t
			}
		}
		decor := get(colDecor)
		edge := get(colEdge)
		note := get(colNote)
		if err := validateBazisPanelStrings(name, decor, decor, edge, note); err != nil {
			return nil, err
		}
		expandedBytes += qty * (len(name) + len(decor) + len(edge) + len(note))
		if expandedBytes > maxBazisExpandedBytes {
			return nil, fmt.Errorf("cutlist CSV exceeds expanded metadata budget (%d KiB)", maxBazisExpandedBytes>>10)
		}
		rows = append(rows, cutlistRow{
			Name:        name,
			DimA:        a,
			DimB:        b,
			Qty:         qty,
			ThicknessMm: thick,
			Decor:       decor,
			EdgeBanding: edge,
			Note:        note,
		})
	}
	if len(rows) == 0 {
		return nil, errors.New("cutlist CSV contains no valid panels")
	}
	return rows, nil
}

type bzTokKind int

const (
	bzEOF bzTokKind = iota
	bzIdent
	bzNum
	bzStr
	bzPunct
)

type bzTok struct {
	kind bzTokKind
	val  string
}

const (
	maxBazisSourceBytes   = 2 << 20
	maxBazisTokens        = 200_000
	maxBazisSteps         = 200_000
	maxBazisDepth         = 64
	maxBazisStringBytes   = 4 << 20
	maxBazisSingleString  = 64 << 10
	maxBazisPanels        = 10_000
	maxBazisPanelQty      = 500
	maxBazisLoopIters     = 4_000
	maxBazisXMLNodes      = 50_000
	maxBazisCSVRows       = 10_000
	maxBazisButtsPerPart  = 32
	maxBazisFieldBytes    = 256
	maxBazisNoteBytes     = 512
	maxBazisExpandedBytes = 2 << 20
	maxBazisMaterials     = 128
	maxBazisBlocks        = 256
	maxBazisHardware      = 256
	maxBazisEdgeBandings  = 128
)

var errNotCutlistCSV = errors.New("CSV does not match furniture / Bazis cutlist columns (expected part name, dimensions, and thickness/material/edge banding)")

func validateBazisPanelStrings(name, block, material, edge, note string) error {
	if len(name) > maxBazisFieldBytes {
		return fmt.Errorf("panel name exceeds %d-byte limit", maxBazisFieldBytes)
	}
	if len(block) > maxBazisFieldBytes {
		return fmt.Errorf("panel block name exceeds %d-byte limit", maxBazisFieldBytes)
	}
	if len(material) > maxBazisFieldBytes {
		return fmt.Errorf("panel material name exceeds %d-byte limit", maxBazisFieldBytes)
	}
	if len(edge) > maxBazisFieldBytes {
		return fmt.Errorf("panel edge banding exceeds %d-byte limit", maxBazisFieldBytes)
	}
	if len(note) > maxBazisNoteBytes {
		return fmt.Errorf("panel note exceeds %d-byte limit", maxBazisNoteBytes)
	}
	return nil
}

func lexBazisJS(src string) ([]bzTok, error) {
	if len(src) > maxBazisSourceBytes {
		return nil, fmt.Errorf("Bazis script exceeds %d MiB source limit", maxBazisSourceBytes>>20)
	}
	var toks []bzTok
	strBytes := 0
	n := len(src)
	i := 0
	for i < n {
		if len(toks) >= maxBazisTokens {
			return nil, fmt.Errorf("Bazis script exceeds token budget (%d)", maxBazisTokens)
		}
		c := src[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			i++
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '/' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			continue
		}
		if c == '/' && i+1 < n && src[i+1] == '*' {
			i += 2
			for i+1 < n && !(src[i] == '*' && src[i+1] == '/') {
				i++
			}
			i += 2
			continue
		}
		if c == '"' || c == '\'' || c == '`' {
			q := c
			i++
			var sb strings.Builder
			for i < n && src[i] != q {
				if src[i] == '\\' && i+1 < n {
					i++
					switch src[i] {
					case 'n':
						sb.WriteByte('\n')
					case 't':
						sb.WriteByte('\t')
					default:
						sb.WriteByte(src[i])
					}
					i++
					continue
				}
				sb.WriteByte(src[i])
				if sb.Len() > maxBazisSingleString {
					return nil, fmt.Errorf("Bazis script string literal exceeds %d KiB limit", maxBazisSingleString>>10)
				}
				i++
			}
			if i < n {
				i++
			}
			s := sb.String()
			strBytes += len(s)
			if strBytes > maxBazisStringBytes {
				return nil, fmt.Errorf("Bazis script string budget exceeded (%d MiB)", maxBazisStringBytes>>20)
			}
			toks = append(toks, bzTok{kind: bzStr, val: s})
			continue
		}
		if (c >= '0' && c <= '9') || (c == '.' && i+1 < n && src[i+1] >= '0' && src[i+1] <= '9') {
			start := i
			for i < n && ((src[i] >= '0' && src[i] <= '9') || src[i] == '.' || src[i] == 'e' || src[i] == 'E') {
				if (src[i] == 'e' || src[i] == 'E') && i+1 < n && (src[i+1] == '+' || src[i+1] == '-') {
					i += 2
					continue
				}
				i++
			}
			toks = append(toks, bzTok{kind: bzNum, val: src[start:i]})
			continue
		}
		r := rune(c)
		if c >= 0x80 || unicode.IsLetter(r) || c == '_' || c == '$' {
			start := i
			for i < n {
				b := src[i]
				if b < 0x80 && !(unicode.IsLetter(rune(b)) || unicode.IsDigit(rune(b)) || b == '_' || b == '$') {
					break
				}
				i++
			}
			toks = append(toks, bzTok{kind: bzIdent, val: src[start:i]})
			continue
		}
		if i+2 < n {
			s3 := src[i : i+3]
			if s3 == "===" || s3 == "!==" {
				toks = append(toks, bzTok{kind: bzPunct, val: s3})
				i += 3
				continue
			}
		}
		if i+1 < n {
			s2 := src[i : i+2]
			switch s2 {
			case "==", "!=", "<=", ">=", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "=>":
				toks = append(toks, bzTok{kind: bzPunct, val: s2})
				i += 2
				continue
			}
		}
		toks = append(toks, bzTok{kind: bzPunct, val: string(c)})
		i++
	}
	toks = append(toks, bzTok{kind: bzEOF})
	return toks, nil
}

type bzValKind int

const (
	bzUndef bzValKind = iota
	bzNumber
	bzString
	bzBool
	bzObj
	bzFunc
	bzBuiltin
)

type bzFuncDef struct {
	params []string
	body   []bzTok
	env    *bzEnv
}

type bzVal struct {
	kind    bzValKind
	num     float64
	str     string
	b       bool
	obj     map[string]*bzVal
	fn      *bzFuncDef
	builtin func(args []*bzVal, self *bzVal) *bzVal
}

func numVal(v float64) *bzVal { return &bzVal{kind: bzNumber, num: v} }
func strVal(s string) *bzVal  { return &bzVal{kind: bzString, str: s} }
func boolVal(b bool) *bzVal   { return &bzVal{kind: bzBool, b: b} }
func undefVal() *bzVal        { return &bzVal{kind: bzUndef} }
func objVal(m map[string]*bzVal) *bzVal {
	if m == nil {
		m = make(map[string]*bzVal)
	}
	return &bzVal{kind: bzObj, obj: m}
}

func (v *bzVal) truthy() bool {
	if v == nil {
		return false
	}
	switch v.kind {
	case bzBool:
		return v.b
	case bzNumber:
		return v.num != 0 && !math.IsNaN(v.num)
	case bzString:
		return v.str != ""
	case bzObj, bzFunc, bzBuiltin:
		return true
	default:
		return false
	}
}

func (v *bzVal) asNum() float64 {
	if v == nil {
		return 0
	}
	switch v.kind {
	case bzNumber:
		return v.num
	case bzBool:
		if v.b {
			return 1
		}
		return 0
	case bzString:
		f, _ := strconv.ParseFloat(strings.TrimSpace(v.str), 64)
		return f
	default:
		return 0
	}
}

func (v *bzVal) asStr() string {
	if v == nil {
		return ""
	}
	switch v.kind {
	case bzString:
		return v.str
	case bzNumber:
		return strconv.FormatFloat(v.num, 'f', -1, 64)
	case bzBool:
		if v.b {
			return "true"
		}
		return "false"
	default:
		return ""
	}
}

type bzEnv struct {
	vars   map[string]*bzVal
	parent *bzEnv
}

func newBzEnv(parent *bzEnv) *bzEnv {
	return &bzEnv{vars: make(map[string]*bzVal), parent: parent}
}

func (e *bzEnv) get(name string) *bzVal {
	for cur := e; cur != nil; cur = cur.parent {
		if v, ok := cur.vars[name]; ok {
			return v
		}
	}
	return undefVal()
}

func (e *bzEnv) set(name string, val *bzVal) {
	for cur := e; cur != nil; cur = cur.parent {
		if _, ok := cur.vars[name]; ok {
			cur.vars[name] = val
			return
		}
	}
	e.vars[name] = val
}

func (e *bzEnv) define(name string, val *bzVal) {
	e.vars[name] = val
}

type bzPanelObj struct {
	id          string
	orientation string
	x1, y1, z1  float64
	x2, y2, z2  float64
	thickness   float64
	block       string
	material    string
	name        string
	butts       []string
	grain       string
	val         *bzVal
}

type bzRuntime struct {
	panels          []*bzPanelObj
	blockStack      []string
	blocksSeen      map[string]bool
	blockOrder      []string
	hardware        map[string]int
	activeMatName   string
	activeThickness float64
	projectName     string
	steps           int
	maxSteps        int
	depth           int
	maxDepth        int
	stringBytes     int
	maxStringBytes  int
	maxPanels       int
	err             error
}

func (rt *bzRuntime) fail(err error) {
	if rt.err == nil && err != nil {
		rt.err = err
	}
}

func (rt *bzRuntime) enterDepth() bool {
	if rt.err != nil {
		return false
	}
	rt.depth++
	if rt.depth > rt.maxDepth {
		rt.fail(fmt.Errorf("Bazis script exceeded nesting depth budget (%d)", rt.maxDepth))
		return false
	}
	return true
}

func (rt *bzRuntime) leaveDepth() {
	if rt.depth > 0 {
		rt.depth--
	}
}

func (rt *bzRuntime) allocStr(s string) *bzVal {
	if rt.err != nil {
		return undefVal()
	}
	if len(s) > maxBazisSingleString {
		rt.fail(fmt.Errorf("Bazis script string exceeds %d KiB limit", maxBazisSingleString>>10))
		return undefVal()
	}
	rt.stringBytes += len(s)
	if rt.stringBytes > rt.maxStringBytes {
		rt.fail(fmt.Errorf("Bazis script exceeded string allocation budget (%d MiB)", rt.maxStringBytes>>20))
		return undefVal()
	}
	return strVal(s)
}

func (rt *bzRuntime) currentBlock() string {
	if len(rt.blockStack) == 0 {
		return ""
	}
	return rt.blockStack[len(rt.blockStack)-1]
}

func (rt *bzRuntime) makePanelObj(orient string, x1, y1, z1, x2, y2, z2, thick float64) *bzVal {
	if rt.err != nil {
		return undefVal()
	}
	if len(rt.panels) >= rt.maxPanels {
		rt.fail(fmt.Errorf("Bazis script exceeded panel budget (%d)", rt.maxPanels))
		return undefVal()
	}
	if x1 > x2 {
		x1, x2 = x2, x1
	}
	if y1 > y2 {
		y1, y2 = y2, y1
	}
	if z1 > z2 {
		z1, z2 = z2, z1
	}
	p := &bzPanelObj{
		id:          fmt.Sprintf("panel-%d", len(rt.panels)+1),
		orientation: orient,
		x1:          x1, y1: y1, z1: z1,
		x2: x2, y2: y2, z2: z2,
		thickness: thick,
		block:     rt.currentBlock(),
		material:  rt.activeMatName,
	}
	m := map[string]*bzVal{
		"Name":         strVal(""),
		"MaterialName": strVal(rt.activeMatName),
		"Thickness":    numVal(thick),
		"Build": {kind: bzBuiltin, builtin: func(args []*bzVal, self *bzVal) *bzVal {
			return self
		}},
		"AddButt": {kind: bzBuiltin, builtin: func(args []*bzVal, self *bzVal) *bzVal {
			if len(p.butts) >= maxBazisButtsPerPart {
				rt.fail(fmt.Errorf("Bazis panel exceeded edge banding limit (%d)", maxBazisButtsPerPart))
				return undefVal()
			}
			if len(args) > 0 {
				s := args[0].asStr()
				if s == "" {
					s = "Edge"
				}
				p.butts = append(p.butts, s)
			} else {
				p.butts = append(p.butts, "Edge")
			}
			return undefVal()
		}},
		"Translate": {kind: bzBuiltin, builtin: func(args []*bzVal, self *bzVal) *bzVal {
			if len(args) >= 3 {
				dx, dy, dz := args[0].asNum(), args[1].asNum(), args[2].asNum()
				p.x1 += dx
				p.x2 += dx
				p.y1 += dy
				p.y2 += dy
				p.z1 += dz
				p.z2 += dz
			}
			return self
		}},
	}
	v := objVal(m)
	p.val = v
	rt.panels = append(rt.panels, p)
	return v
}

type bzExec struct {
	toks   []bzTok
	pos    int
	env    *bzEnv
	rt     *bzRuntime
	ret    *bzVal
	hasRet bool
}

func (ex *bzExec) peek(off int) bzTok {
	idx := ex.pos + off
	if idx < 0 || idx >= len(ex.toks) {
		return bzTok{kind: bzEOF}
	}
	return ex.toks[idx]
}

func (ex *bzExec) next() bzTok {
	t := ex.peek(0)
	if ex.pos < len(ex.toks) {
		ex.pos++
	}
	return t
}

func (ex *bzExec) match(val string) bool {
	if ex.peek(0).val == val {
		ex.pos++
		return true
	}
	return false
}

func (ex *bzExec) step() bool {
	if ex.rt.err != nil {
		return false
	}
	ex.rt.steps++
	if ex.rt.steps > ex.rt.maxSteps {
		ex.rt.fail(fmt.Errorf("Bazis script exceeded execution step budget (%d)", ex.rt.maxSteps))
		return false
	}
	return true
}

func (ex *bzExec) skipBalanced(open, close string) []bzTok {
	start := ex.pos
	if ex.peek(0).val != open {
		return nil
	}
	depth := 0
	for ex.peek(0).kind != bzEOF {
		t := ex.next()
		if t.val == open {
			depth++
		} else if t.val == close {
			depth--
			if depth == 0 {
				return append([]bzTok(nil), ex.toks[start+1:ex.pos-1]...)
			}
		}
	}
	return nil
}

func (ex *bzExec) runBlock(toks []bzTok, env *bzEnv) *bzVal {
	if !ex.rt.enterDepth() {
		return undefVal()
	}
	defer ex.rt.leaveDepth()
	sub := &bzExec{toks: append(toks, bzTok{kind: bzEOF}), pos: 0, env: env, rt: ex.rt}
	sub.hoistFunctions()
	for sub.peek(0).kind != bzEOF && !sub.hasRet && sub.step() {
		sub.execStmt()
	}
	if sub.hasRet {
		return sub.ret
	}
	return undefVal()
}

func (ex *bzExec) hoistFunctions() {
	saved := ex.pos
	depth := 0
	for ex.pos < len(ex.toks) {
		t := ex.toks[ex.pos]
		if t.val == "{" {
			depth++
			ex.pos++
			continue
		}
		if t.val == "}" {
			depth--
			ex.pos++
			continue
		}
		if depth == 0 && t.kind == bzIdent && t.val == "function" && ex.peek(1).kind == bzIdent {
			ex.pos++
			name := ex.next().val
			params := ex.parseParamList()
			body := ex.skipBalanced("{", "}")
			ex.env.define(name, &bzVal{kind: bzFunc, fn: &bzFuncDef{params: params, body: body, env: ex.env}})
			continue
		}
		ex.pos++
	}
	ex.pos = saved
}

func (ex *bzExec) parseParamList() []string {
	var params []string
	if !ex.match("(") {
		return params
	}
	for ex.peek(0).kind != bzEOF && ex.peek(0).val != ")" {
		if ex.peek(0).kind == bzIdent {
			params = append(params, ex.next().val)
		} else {
			ex.next()
		}
		ex.match(",")
	}
	ex.match(")")
	return params
}

func (ex *bzExec) execStmt() {
	if !ex.step() {
		return
	}
	if !ex.rt.enterDepth() {
		return
	}
	defer ex.rt.leaveDepth()
	t := ex.peek(0)
	if t.kind == bzEOF {
		return
	}
	if t.val == ";" {
		ex.next()
		return
	}
	if t.val == "{" {
		body := ex.skipBalanced("{", "}")
		sub := &bzExec{toks: append(body, bzTok{kind: bzEOF}), pos: 0, env: ex.env, rt: ex.rt}
		for sub.peek(0).kind != bzEOF && !sub.hasRet && sub.step() {
			sub.execStmt()
		}
		if sub.hasRet {
			ex.hasRet = true
			ex.ret = sub.ret
		}
		return
	}
	if t.kind == bzIdent {
		switch t.val {
		case "var", "let", "const":
			ex.next()
			for ex.peek(0).kind != bzEOF {
				nameTok := ex.next()
				val := undefVal()
				if ex.match("=") {
					val = ex.evalExpr()
				}
				if nameTok.kind == bzIdent {
					ex.env.define(nameTok.val, val)
				}
				if !ex.match(",") {
					break
				}
			}
			ex.match(";")
			return
		case "function":
			ex.next()
			name := ""
			if ex.peek(0).kind == bzIdent {
				name = ex.next().val
			}
			params := ex.parseParamList()
			body := ex.skipBalanced("{", "}")
			if name != "" {
				ex.env.define(name, &bzVal{kind: bzFunc, fn: &bzFuncDef{params: params, body: body, env: ex.env}})
			}
			return
		case "return":
			ex.next()
			if ex.peek(0).val != ";" && ex.peek(0).val != "}" && ex.peek(0).kind != bzEOF {
				ex.ret = ex.evalExpr()
			} else {
				ex.ret = undefVal()
			}
			ex.hasRet = true
			ex.match(";")
			return
		case "if":
			ex.next()
			ex.match("(")
			cond := ex.evalExpr()
			ex.match(")")
			if cond.truthy() {
				ex.execStmt()
				if ex.peek(0).kind == bzIdent && ex.peek(0).val == "else" {
					ex.next()
					ex.skipStmt()
				}
			} else {
				ex.skipStmt()
				if ex.peek(0).kind == bzIdent && ex.peek(0).val == "else" {
					ex.next()
					ex.execStmt()
				}
			}
			return
		case "for":
			ex.next()
			if !ex.match("(") {
				return
			}
			loopEnv := newBzEnv(ex.env)
			prevEnv := ex.env
			ex.env = loopEnv
			if ex.peek(0).val != ";" {
				ex.execStmt()
			} else {
				ex.next()
			}
			condStart := ex.pos
			for ex.peek(0).kind != bzEOF && ex.peek(0).val != ";" {
				ex.next()
			}
			condToks := append([]bzTok(nil), ex.toks[condStart:ex.pos]...)
			ex.match(";")
			stepStart := ex.pos
			depth := 0
			for ex.peek(0).kind != bzEOF {
				if ex.peek(0).val == "(" {
					depth++
				}
				if ex.peek(0).val == ")" {
					if depth == 0 {
						break
					}
					depth--
				}
				ex.next()
			}
			stepToks := append([]bzTok(nil), ex.toks[stepStart:ex.pos]...)
			ex.match(")")
			var bodyToks []bzTok
			if ex.peek(0).val == "{" {
				bodyToks = ex.skipBalanced("{", "}")
			} else {
				bStart := ex.pos
				ex.skipStmt()
				bodyToks = append([]bzTok(nil), ex.toks[bStart:ex.pos]...)
			}
			completed := false
			for it := 0; it < maxBazisLoopIters && ex.step() && !ex.hasRet; it++ {
				if len(condToks) > 0 {
					ce := &bzExec{toks: append(append([]bzTok(nil), condToks...), bzTok{kind: bzEOF}), env: loopEnv, rt: ex.rt}
					if !ce.evalExpr().truthy() {
						completed = true
						break
					}
				}
				be := &bzExec{toks: append(append([]bzTok(nil), bodyToks...), bzTok{kind: bzEOF}), env: loopEnv, rt: ex.rt}
				for be.peek(0).kind != bzEOF && !be.hasRet && be.step() {
					be.execStmt()
				}
				if be.hasRet {
					ex.hasRet = true
					ex.ret = be.ret
					completed = true
					break
				}
				if len(stepToks) > 0 {
					se := &bzExec{toks: append(append([]bzTok(nil), stepToks...), bzTok{kind: bzEOF}), env: loopEnv, rt: ex.rt}
					se.evalExpr()
				}
			}
			if !completed && !ex.hasRet && ex.rt.err == nil {
				ex.rt.fail(fmt.Errorf("Bazis script loop exceeded iteration limit (%d)", maxBazisLoopIters))
			}
			ex.env = prevEnv
			return
		}
	}
	ex.evalExpr()
	ex.match(";")
}

func (ex *bzExec) skipStmt() {
	if !ex.rt.enterDepth() {
		return
	}
	defer ex.rt.leaveDepth()
	if ex.peek(0).val == "{" {
		ex.skipBalanced("{", "}")
		return
	}
	if ex.peek(0).kind == bzIdent && ex.peek(0).val == "if" {
		ex.next()
		ex.skipBalanced("(", ")")
		ex.skipStmt()
		if ex.peek(0).kind == bzIdent && ex.peek(0).val == "else" {
			ex.next()
			ex.skipStmt()
		}
		return
	}
	depthP, depthB := 0, 0
	for ex.peek(0).kind != bzEOF {
		t := ex.next()
		if t.val == "(" {
			depthP++
		}
		if t.val == ")" && depthP > 0 {
			depthP--
		}
		if t.val == "{" {
			depthB++
		}
		if t.val == "}" && depthB > 0 {
			depthB--
		}
		if depthP == 0 && depthB == 0 && t.val == ";" {
			return
		}
	}
}

func (ex *bzExec) evalExpr() *bzVal { return ex.evalAssign() }

func (ex *bzExec) evalAssign() *bzVal {
	if !ex.step() || !ex.rt.enterDepth() {
		return undefVal()
	}
	defer ex.rt.leaveDepth()
	saved := ex.pos
	if ex.peek(0).kind == bzIdent {
		name := ex.next().val
		if ex.peek(0).val == "=" || ex.peek(0).val == "+=" || ex.peek(0).val == "-=" || ex.peek(0).val == "*=" || ex.peek(0).val == "/=" {
			op := ex.next().val
			rhs := ex.evalAssign()
			cur := ex.env.get(name)
			var res *bzVal
			switch op {
			case "=":
				res = rhs
			case "+=":
				if cur.kind == bzString || rhs.kind == bzString {
					res = ex.rt.allocStr(cur.asStr() + rhs.asStr())
				} else {
					res = numVal(cur.asNum() + rhs.asNum())
				}
			case "-=":
				res = numVal(cur.asNum() - rhs.asNum())
			case "*=":
				res = numVal(cur.asNum() * rhs.asNum())
			case "/=":
				if rhs.asNum() != 0 {
					res = numVal(cur.asNum() / rhs.asNum())
				} else {
					res = numVal(0)
				}
			}
			ex.env.set(name, res)
			return res
		}
		if ex.peek(0).val == "." && ex.peek(1).kind == bzIdent && ex.peek(2).val == "=" {
			ex.next()
			prop := ex.next().val
			ex.next()
			rhs := ex.evalAssign()
			obj := ex.env.get(name)
			if obj.kind == bzObj && obj.obj != nil {
				obj.obj[prop] = rhs
				if name == "ActiveMaterial" && prop == "Thickness" && rhs.asNum() > 0 {
					ex.rt.activeThickness = rhs.asNum()
				}
				if name == "ActiveMaterial" && prop == "Name" && rhs.asStr() != "" {
					ex.rt.activeMatName = rhs.asStr()
				}
			}
			return rhs
		}
		ex.pos = saved
	}
	return ex.evalTernary()
}

func (ex *bzExec) evalTernary() *bzVal {
	cond := ex.evalOr()
	if ex.match("?") {
		if cond.truthy() {
			tVal := ex.evalExpr()
			if ex.match(":") {
				ex.evalExprSkip()
			}
			return tVal
		}
		ex.evalExprSkip()
		if ex.match(":") {
			return ex.evalExpr()
		}
		return undefVal()
	}
	return cond
}

func (ex *bzExec) evalExprSkip() {
	depth := 0
	for ex.peek(0).kind != bzEOF {
		v := ex.peek(0).val
		if v == "(" || v == "[" || v == "{" {
			depth++
		}
		if v == ")" || v == "]" || v == "}" {
			if depth == 0 {
				return
			}
			depth--
		}
		if depth == 0 && (v == ":" || v == "," || v == ";") {
			return
		}
		ex.next()
	}
}

func (ex *bzExec) evalOr() *bzVal {
	left := ex.evalAnd()
	for ex.match("||") {
		right := ex.evalAnd()
		if left.truthy() {
			continue
		}
		left = right
	}
	return left
}

func (ex *bzExec) evalAnd() *bzVal {
	left := ex.evalEquality()
	for ex.match("&&") {
		right := ex.evalEquality()
		if !left.truthy() {
			continue
		}
		left = right
	}
	return left
}

func (ex *bzExec) evalEquality() *bzVal {
	left := ex.evalCompare()
	for {
		op := ex.peek(0).val
		if op != "==" && op != "===" && op != "!=" && op != "!==" {
			break
		}
		ex.next()
		right := ex.evalCompare()
		eq := false
		if left.kind == bzString || right.kind == bzString {
			eq = left.asStr() == right.asStr()
		} else {
			eq = left.asNum() == right.asNum()
		}
		if op == "!=" || op == "!==" {
			eq = !eq
		}
		left = boolVal(eq)
	}
	return left
}

func (ex *bzExec) evalCompare() *bzVal {
	left := ex.evalAdd()
	for {
		op := ex.peek(0).val
		if op != "<" && op != "<=" && op != ">" && op != ">=" {
			break
		}
		ex.next()
		right := ex.evalAdd()
		a, b := left.asNum(), right.asNum()
		switch op {
		case "<":
			left = boolVal(a < b)
		case "<=":
			left = boolVal(a <= b)
		case ">":
			left = boolVal(a > b)
		case ">=":
			left = boolVal(a >= b)
		}
	}
	return left
}

func (ex *bzExec) evalAdd() *bzVal {
	left := ex.evalMul()
	for {
		op := ex.peek(0).val
		if op != "+" && op != "-" {
			break
		}
		ex.next()
		right := ex.evalMul()
		if op == "+" {
			if left.kind == bzString || right.kind == bzString {
				left = ex.rt.allocStr(left.asStr() + right.asStr())
			} else {
				left = numVal(left.asNum() + right.asNum())
			}
		} else {
			left = numVal(left.asNum() - right.asNum())
		}
	}
	return left
}

func (ex *bzExec) evalMul() *bzVal {
	left := ex.evalUnary()
	for {
		op := ex.peek(0).val
		if op != "*" && op != "/" && op != "%" {
			break
		}
		ex.next()
		right := ex.evalUnary()
		a, b := left.asNum(), right.asNum()
		switch op {
		case "*":
			left = numVal(a * b)
		case "/":
			if b != 0 {
				left = numVal(a / b)
			} else {
				left = numVal(0)
			}
		case "%":
			if b != 0 {
				left = numVal(math.Mod(a, b))
			} else {
				left = numVal(0)
			}
		}
	}
	return left
}

func (ex *bzExec) evalUnary() *bzVal {
	if !ex.rt.enterDepth() {
		return undefVal()
	}
	defer ex.rt.leaveDepth()
	if ex.match("!") {
		return boolVal(!ex.evalUnary().truthy())
	}
	if ex.match("-") {
		return numVal(-ex.evalUnary().asNum())
	}
	if ex.match("+") {
		return numVal(ex.evalUnary().asNum())
	}
	if ex.peek(0).kind == bzIdent && ex.peek(0).val == "new" {
		ex.next()
		return ex.evalPostfix()
	}
	return ex.evalPostfix()
}

func (ex *bzExec) evalPostfix() *bzVal {
	var parent *bzVal
	val := ex.evalPrimary()
	for {
		if ex.match(".") {
			prop := ex.next().val
			parent = val
			if val.kind == bzObj && val.obj != nil {
				if v, ok := val.obj[prop]; ok {
					val = v
				} else {
					val = undefVal()
				}
			} else {
				val = undefVal()
			}
			continue
		}
		if ex.match("(") {
			var args []*bzVal
			for ex.peek(0).kind != bzEOF && ex.peek(0).val != ")" {
				args = append(args, ex.evalExpr())
				if !ex.match(",") {
					break
				}
			}
			ex.match(")")
			val = ex.callVal(val, args, parent)
			parent = nil
			continue
		}
		if ex.match("++") {
			return numVal(val.asNum())
		}
		if ex.match("--") {
			return numVal(val.asNum())
		}
		break
	}
	return val
}

func (ex *bzExec) callVal(fn *bzVal, args []*bzVal, self *bzVal) *bzVal {
	if fn == nil || !ex.step() {
		return undefVal()
	}
	if fn.kind == bzBuiltin && fn.builtin != nil {
		return fn.builtin(args, self)
	}
	if fn.kind == bzFunc && fn.fn != nil {
		callEnv := newBzEnv(fn.fn.env)
		for i, p := range fn.fn.params {
			if i < len(args) {
				callEnv.define(p, args[i])
			} else {
				callEnv.define(p, undefVal())
			}
		}
		return ex.runBlock(append([]bzTok(nil), fn.fn.body...), callEnv)
	}
	return undefVal()
}

func (ex *bzExec) evalPrimary() *bzVal {
	t := ex.peek(0)
	switch t.kind {
	case bzNum:
		ex.next()
		f, _ := strconv.ParseFloat(t.val, 64)
		return numVal(f)
	case bzStr:
		ex.next()
		return strVal(t.val)
	case bzIdent:
		ex.next()
		switch t.val {
		case "true":
			return boolVal(true)
		case "false":
			return boolVal(false)
		case "null", "undefined":
			return undefVal()
		case "function":
			if ex.peek(0).kind == bzIdent {
				ex.next()
			}
			params := ex.parseParamList()
			body := ex.skipBalanced("{", "}")
			return &bzVal{kind: bzFunc, fn: &bzFuncDef{params: params, body: body, env: ex.env}}
		default:
			if ex.peek(0).val == "++" {
				ex.next()
				cur := ex.env.get(t.val).asNum()
				ex.env.set(t.val, numVal(cur+1))
				return numVal(cur)
			}
			if ex.peek(0).val == "--" {
				ex.next()
				cur := ex.env.get(t.val).asNum()
				ex.env.set(t.val, numVal(cur-1))
				return numVal(cur)
			}
			return ex.env.get(t.val)
		}
	case bzPunct:
		if t.val == "(" {
			ex.next()
			v := ex.evalExpr()
			ex.match(")")
			return v
		}
		if t.val == "[" {
			ex.skipBalanced("[", "]")
			return objVal(nil)
		}
		if t.val == "{" {
			ex.skipBalanced("{", "}")
			return objVal(nil)
		}
	}
	ex.next()
	return undefVal()
}

var reBazisHintThick = regexp.MustCompile(`(?i)(?:материал|толщин|thickness|material)[^0-9\n]{0,20}(\d+(?:[.,]\d+)?)\s*(?:мм|mm)`)

func detectBazisScript(src string) bool {
	return strings.Contains(src, "AddVertPanel") ||
		strings.Contains(src, "AddHorizPanel") ||
		strings.Contains(src, "AddFrontPanel") ||
		strings.Contains(src, "AddPanel(") ||
		strings.Contains(src, "BeginBlock") ||
		strings.Contains(src, "ActiveMaterial")
}

func inspectBazisScript(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	src := string(data)
	if !detectBazisScript(src) {
		return errors.New("script does not use Bazis-Mebelshchik panel API (AddVertPanel / AddHorizPanel / AddFrontPanel / AddPanel / BeginBlock)")
	}

	defaultThick := 16.0
	if m := reBazisHintThick.FindStringSubmatch(src); len(m) > 1 {
		if v, err := strconv.ParseFloat(strings.ReplaceAll(m[1], ",", "."), 64); err == nil && v > 0 && v <= 100 {
			defaultThick = v
		}
	}

	rt := &bzRuntime{
		blocksSeen:      make(map[string]bool),
		hardware:        make(map[string]int),
		activeMatName:   fmt.Sprintf("ЛДСП %.0f мм", defaultThick),
		activeThickness: defaultThick,
		maxSteps:        maxBazisSteps,
		maxDepth:        maxBazisDepth,
		maxStringBytes:  maxBazisStringBytes,
		maxPanels:       maxBazisPanels,
	}

	env := newBzEnv(nil)
	activeMatObj := objVal(map[string]*bzVal{
		"Thickness": numVal(defaultThick),
		"Name":      strVal(rt.activeMatName),
		"Make": {kind: bzBuiltin, builtin: func(args []*bzVal, self *bzVal) *bzVal {
			if len(args) >= 1 && args[0].asStr() != "" {
				rt.activeMatName = args[0].asStr()
				self.obj["Name"] = strVal(rt.activeMatName)
			}
			if len(args) >= 2 && args[1].asNum() > 0 {
				rt.activeThickness = args[1].asNum()
				self.obj["Thickness"] = numVal(rt.activeThickness)
			}
			return self
		}},
	})
	env.define("ActiveMaterial", activeMatObj)
	env.define("SetActiveMaterial", &bzVal{kind: bzBuiltin, builtin: func(args []*bzVal, self *bzVal) *bzVal {
		if len(args) >= 1 && args[0].asStr() != "" {
			rt.activeMatName = args[0].asStr()
			activeMatObj.obj["Name"] = strVal(rt.activeMatName)
		}
		if len(args) >= 2 && args[1].asNum() > 0 {
			rt.activeThickness = args[1].asNum()
			activeMatObj.obj["Thickness"] = numVal(rt.activeThickness)
		}
		return undefVal()
	}})
	env.define("Math", objVal(map[string]*bzVal{
		"abs": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) > 0 {
				return numVal(math.Abs(a[0].asNum()))
			}
			return numVal(0)
		}},
		"min": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) >= 2 {
				return numVal(math.Min(a[0].asNum(), a[1].asNum()))
			}
			return numVal(0)
		}},
		"max": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) >= 2 {
				return numVal(math.Max(a[0].asNum(), a[1].asNum()))
			}
			return numVal(0)
		}},
		"round": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) > 0 {
				return numVal(math.Round(a[0].asNum()))
			}
			return numVal(0)
		}},
		"floor": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) > 0 {
				return numVal(math.Floor(a[0].asNum()))
			}
			return numVal(0)
		}},
		"ceil": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) > 0 {
				return numVal(math.Ceil(a[0].asNum()))
			}
			return numVal(0)
		}},
		"sqrt": {kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
			if len(a) > 0 {
				return numVal(math.Sqrt(a[0].asNum()))
			}
			return numVal(0)
		}},
		"PI": numVal(math.Pi),
	}))
	env.define("Action", objVal(map[string]*bzVal{
		"Finish": {kind: bzBuiltin, builtin: func(_ []*bzVal, _ *bzVal) *bzVal { return undefVal() }},
	}))
	env.define("ViewAll", &bzVal{kind: bzBuiltin, builtin: func(_ []*bzVal, _ *bzVal) *bzVal { return undefVal() }})
	env.define("alert", &bzVal{kind: bzBuiltin, builtin: func(_ []*bzVal, _ *bzVal) *bzVal { return undefVal() }})
	env.define("BeginBlock", &bzVal{kind: bzBuiltin, builtin: func(args []*bzVal, _ *bzVal) *bzVal {
		name := "Block"
		if len(args) > 0 && args[0].asStr() != "" {
			name = args[0].asStr()
		}
		if len(rt.blockStack) == 0 && rt.projectName == "" {
			rt.projectName = name
		}
		rt.blockStack = append(rt.blockStack, name)
		if !rt.blocksSeen[name] {
			rt.blocksSeen[name] = true
			rt.blockOrder = append(rt.blockOrder, name)
		}
		return undefVal()
	}})
	env.define("EndBlock", &bzVal{kind: bzBuiltin, builtin: func(_ []*bzVal, _ *bzVal) *bzVal {
		if len(rt.blockStack) > 0 {
			rt.blockStack = rt.blockStack[:len(rt.blockStack)-1]
		}
		return undefVal()
	}})
	// Bazis API:
	// AddVertPanel(z1, y1, z2, y2, x) -> thickness along +X
	// AddHorizPanel(x1, z1, x2, z2, y) -> thickness along +Y
	// AddFrontPanel(x1, y1, x2, y2, z) -> thickness along +Z
	env.define("AddVertPanel", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		if len(a) < 5 {
			return undefVal()
		}
		t := rt.activeThickness
		return rt.makePanelObj("vertical", a[4].asNum(), a[1].asNum(), a[0].asNum(), a[4].asNum()+t, a[3].asNum(), a[2].asNum(), t)
	}})
	env.define("AddHorizPanel", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		if len(a) < 5 {
			return undefVal()
		}
		t := rt.activeThickness
		return rt.makePanelObj("horizontal", a[0].asNum(), a[4].asNum(), a[1].asNum(), a[2].asNum(), a[4].asNum()+t, a[3].asNum(), t)
	}})
	env.define("AddFrontPanel", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		if len(a) < 5 {
			return undefVal()
		}
		t := rt.activeThickness
		return rt.makePanelObj("front", a[0].asNum(), a[1].asNum(), a[4].asNum(), a[2].asNum(), a[3].asNum(), a[4].asNum()+t, t)
	}})
	env.define("AddPanel", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		w, h := 400.0, 300.0
		if len(a) >= 2 {
			w, h = a[0].asNum(), a[1].asNum()
		}
		t := rt.activeThickness
		return rt.makePanelObj("front", 0, 0, 0, w, h, t, t)
	}})
	env.define("AddFastener", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		name := "Fastener"
		if len(a) > 0 && a[0].asStr() != "" {
			name = a[0].asStr()
		}
		rt.hardware[name]++
		return undefVal()
	}})
	env.define("AddFurniture", &bzVal{kind: bzBuiltin, builtin: func(a []*bzVal, _ *bzVal) *bzVal {
		name := "Hardware"
		if len(a) > 0 && a[0].asStr() != "" {
			name = a[0].asStr()
		}
		rt.hardware[name]++
		return undefVal()
	}})

	toks, err := lexBazisJS(src)
	if err != nil {
		return err
	}
	ex := &bzExec{toks: toks, pos: 0, env: env, rt: rt}
	ex.hoistFunctions()
	for ex.peek(0).kind != bzEOF && !ex.hasRet && ex.step() {
		ex.execStmt()
	}

	if rt.err != nil {
		return rt.err
	}
	if len(rt.panels) == 0 {
		return errors.New("Bazis script executed with zero generated panels")
	}

	dir := filepath.Dir(path)
	stem := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	comp := newCompanionCollector(dir)
	defer comp.close()
	cutlistByName := make(map[string]cutlistRow)
	companionCutlistName := ""
	for _, cand := range []string{stem + ".csv", stem + ".CSV"} {
		rel, rawCSV, found, readErr := comp.readAuthorized(dir, cand)
		if readErr != nil {
			if errors.Is(readErr, errCompanionUnauthorized) {
				continue
			}
			return readErr
		}
		if !found {
			continue
		}
		rows, parseErr := parseFurnitureCSVBytes(rawCSV)
		if parseErr != nil {
			if errors.Is(parseErr, errNotCutlistCSV) {
				continue
			}
			return parseErr
		}
		companionCutlistName = rel
		for _, r := range rows {
			cutlistByName[strings.ToLower(strings.TrimSpace(r.Name))] = r
		}
		break
	}
	s.Companions = comp.list()
	s.VerifiedCompanions = comp.verifiedList()

	// Bazis (X right, Y up, Z front) maps to Caliper Z-up world as (X, -Z, Y) so the front facade faces -Y toward the camera.
	var panels []FurniturePanelSummary
	for _, p := range rt.panels {
		name := p.val.obj["Name"].asStr()
		if name == "" {
			name = p.id
		}
		mat := p.val.obj["MaterialName"].asStr()
		if mat == "" {
			mat = p.material
		}
		thick := p.val.obj["Thickness"].asNum()
		if thick <= 0 {
			thick = p.thickness
		}
		dx := math.Abs(p.x2 - p.x1)
		dy := math.Abs(p.y2 - p.y1)
		dz := math.Abs(p.z2 - p.z1)
		var lenMm, widMm float64
		switch p.orientation {
		case "vertical":
			lenMm, widMm = dy, dz
		case "horizontal":
			lenMm, widMm = dx, dz
		default:
			lenMm, widMm = dx, dy
		}
		if lenMm < widMm {
			lenMm, widMm = widMm, lenMm
		}
		edgeSpec := ""
		edgeSides := len(p.butts)
		note := ""
		if len(p.butts) > 0 {
			edgeSpec = strings.Join(p.butts, ", ")
		}
		if row, ok := cutlistByName[strings.ToLower(strings.TrimSpace(name))]; ok {
			if row.Decor != "" {
				mat = row.Decor
			}
			if row.ThicknessMm > 0 {
				thick = row.ThicknessMm
			}
			if row.EdgeBanding != "" {
				edgeSpec = row.EdgeBanding
				edgeSides = inferEdgeSides(edgeSpec)
			}
			note = row.Note
		}
		col, _ := guessDecorColor(mat)
		grain := inferGrain(mat)
		if err := validateBazisPanelStrings(name, p.block, mat, edgeSpec, note); err != nil {
			return err
		}
		areaM2 := round3((lenMm * widMm) / 1_000_000.0)
		edgeLenM := computeEdgeLengthM(lenMm, widMm, edgeSides)
		panels = append(panels, FurniturePanelSummary{
			ID:          p.id,
			Name:        name,
			Block:       p.block,
			Orientation: p.orientation,
			MinMm:       [3]float64{round2(p.x1), round2(-p.z2), round2(p.y1)},
			MaxMm:       [3]float64{round2(p.x2), round2(-p.z1), round2(p.y2)},
			LengthMm:    round2(lenMm),
			WidthMm:     round2(widMm),
			ThicknessMm: round2(thick),
			Material:    mat,
			Color:       col,
			Grain:       grain,
			EdgeBanding: edgeSpec,
			EdgeSides:   edgeSides,
			EdgeLengthM: edgeLenM,
			AreaM2:      areaM2,
			Note:        note,
		})
	}

	return finalizeFurnitureSummary(s, "bazis-script", rt.projectName, defaultThick, companionCutlistName, rt.blockOrder, rt.hardware, panels)
}

func inspectBazisXML(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(data) > maxBazisSourceBytes {
		return fmt.Errorf("Bazis XML exceeds %d MiB size limit", maxBazisSourceBytes>>20)
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	var panels []FurniturePanelSummary
	expandedBytes := 0
	hardware := make(map[string]int)
	var blockOrder []string
	blocksSeen := make(map[string]bool)
	projectName := ""

	type xmlPanelDraft struct {
		name    string
		block   string
		mat     string
		edge    string
		note    string
		l, w, t float64
		x, y, z float64
		hasPos  bool
		qty     int
	}
	var stack []string
	var cur *xmlPanelDraft
	curBlock := ""
	var charBuf strings.Builder
	nodeCount := 0

	parseF := func(raw string) float64 {
		v, _ := strconv.ParseFloat(strings.TrimSpace(strings.ReplaceAll(raw, ",", ".")), 64)
		if !isFinite(v) {
			return 0
		}
		return v
	}

	isPanelTag := func(tag string) bool {
		switch strings.ToLower(tag) {
		case "панель", "деталь", "panel", "part", "board":
			return true
		}
		return false
	}

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("invalid XML: %w", err)
		}
		switch el := tok.(type) {
		case xml.StartElement:
			nodeCount++
			if nodeCount > maxBazisXMLNodes {
				return fmt.Errorf("Bazis XML exceeds node budget (%d)", maxBazisXMLNodes)
			}
			tag := el.Name.Local
			low := strings.ToLower(tag)
			stack = append(stack, low)
			if len(stack) > maxBazisDepth {
				return fmt.Errorf("Bazis XML exceeds nesting depth budget (%d)", maxBazisDepth)
			}
			charBuf.Reset()
			attrMap := make(map[string]string, len(el.Attr))
			for _, a := range el.Attr {
				attrMap[strings.ToLower(a.Name.Local)] = strings.TrimSpace(a.Value)
			}
			if (low == "проект" || low == "изделие" || low == "project" || low == "model") && projectName == "" {
				for _, k := range []string{"наименование", "имя", "name", "title"} {
					if v := attrMap[k]; v != "" {
						projectName = v
						break
					}
				}
			}
			if low == "блок" || low == "сборка" || low == "block" || low == "group" {
				for _, k := range []string{"наименование", "имя", "name"} {
					if v := attrMap[k]; v != "" {
						curBlock = v
						if !blocksSeen[v] {
							blocksSeen[v] = true
							blockOrder = append(blockOrder, v)
						}
						break
					}
				}
			}
			if isPanelTag(low) {
				cur = &xmlPanelDraft{block: curBlock, t: 16, qty: 1}
				for k, v := range attrMap {
					switch k {
					case "наименование", "имя", "name", "позиция":
						if cur.name == "" {
							cur.name = v
						}
					case "материал", "декор", "material", "decor":
						cur.mat = v
					case "кромка", "кромление", "облицовка", "edge", "edgebanding":
						cur.edge = v
					case "длина", "length", "l", "a", "а":
						cur.l = parseF(v)
					case "ширина", "width", "w", "b", "б":
						cur.w = parseF(v)
					case "толщина", "thickness", "t":
						if tv := parseF(v); tv > 0 {
							cur.t = tv
						}
					case "количество", "qty", "count":
						if strings.TrimSpace(v) != "" {
							q := int(math.Round(parseF(v)))
							if q <= 0 || q > maxBazisPanelQty {
								return fmt.Errorf("Bazis XML panel quantity %d exceeds allowed range 1..%d", q, maxBazisPanelQty)
							}
							cur.qty = q
						}
					case "x":
						cur.x = parseF(v)
						cur.hasPos = true
					case "y":
						cur.y = parseF(v)
						cur.hasPos = true
					case "z":
						cur.z = parseF(v)
						cur.hasPos = true
					}
				}
			}
			if cur != nil && (low == "кромка" || low == "облицовка" || low == "edge" || low == "butt") {
				for _, k := range []string{"материал", "наименование", "name", "spec"} {
					if v := attrMap[k]; v != "" {
						if cur.edge == "" {
							cur.edge = v
						} else {
							cur.edge += ", " + v
						}
						break
					}
				}
			}
			if low == "фурнитура" || low == "крепеж" || low == "крепёж" || low == "hardware" || low == "fastener" {
				hwName := attrMap["наименование"]
				if hwName == "" {
					hwName = attrMap["name"]
				}
				q := 1
				if qv := int(math.Round(parseF(attrMap["количество"]))); qv > 0 {
					q = qv
				}
				if hwName != "" {
					hardware[hwName] += q
				}
			}
		case xml.CharData:
			if charBuf.Len()+len(el) > maxBazisSingleString {
				return fmt.Errorf("Bazis XML text node exceeds %d KiB limit", maxBazisSingleString>>10)
			}
			charBuf.Write(el)
		case xml.EndElement:
			low := strings.ToLower(el.Name.Local)
			txt := strings.TrimSpace(charBuf.String())
			if cur != nil && txt != "" {
				switch low {
				case "наименование", "имя", "name":
					if cur.name == "" {
						cur.name = txt
					}
				case "материал", "декор", "material", "decor":
					if cur.mat == "" {
						cur.mat = txt
					}
				case "кромка", "кромление", "облицовка", "edge", "edgebanding":
					if cur.edge == "" {
						cur.edge = txt
					}
				case "примечание", "note":
					cur.note = txt
				case "длина", "length", "a", "а":
					if cur.l == 0 {
						cur.l = parseF(txt)
					}
				case "ширина", "width", "b", "б":
					if cur.w == 0 {
						cur.w = parseF(txt)
					}
				case "толщина", "thickness":
					if tv := parseF(txt); tv > 0 {
						cur.t = tv
					}
				case "количество", "qty", "count":
					q := int(math.Round(parseF(txt)))
					if q <= 0 || q > maxBazisPanelQty {
						return fmt.Errorf("Bazis XML panel quantity %d exceeds allowed range 1..%d", q, maxBazisPanelQty)
					}
					cur.qty = q
				}
			}
			if isPanelTag(low) && cur != nil {
				if cur.l > 0 && cur.w > 0 {
					if len(panels)+cur.qty > maxBazisPanels {
						return fmt.Errorf("Bazis XML exceeds maximum expanded panel limit (%d)", maxBazisPanels)
					}
					panelName := cur.name
					if panelName == "" {
						panelName = fmt.Sprintf("panel-%d", len(panels)+1)
					}
					panelMat := cur.mat
					if panelMat == "" {
						panelMat = fmt.Sprintf("ЛДСП %.0f мм", cur.t)
					}
					if err := validateBazisPanelStrings(panelName, cur.block, panelMat, cur.edge, cur.note); err != nil {
						return err
					}
					expandedBytes += cur.qty * (len(panelName) + len(cur.block) + len(panelMat) + len(cur.edge) + len(cur.note))
					if expandedBytes > maxBazisExpandedBytes {
						return fmt.Errorf("Bazis XML exceeds expanded metadata budget (%d KiB)", maxBazisExpandedBytes>>10)
					}
					for q := 0; q < cur.qty; q++ {
						id := fmt.Sprintf("panel-%d", len(panels)+1)
						name := cur.name
						if name == "" {
							name = id
						}
						mat := cur.mat
						if mat == "" {
							mat = fmt.Sprintf("ЛДСП %.0f мм", cur.t)
						}
						col, _ := guessDecorColor(mat)
						sides := inferEdgeSides(cur.edge)
						panels = append(panels, FurniturePanelSummary{
							ID:          id,
							Name:        name,
							Block:       cur.block,
							Orientation: "horizontal",
							LengthMm:    round2(max(cur.l, cur.w)),
							WidthMm:     round2(min(cur.l, cur.w)),
							ThicknessMm: round2(cur.t),
							Material:    mat,
							Color:       col,
							Grain:       inferGrain(mat),
							EdgeBanding: cur.edge,
							EdgeSides:   sides,
							EdgeLengthM: computeEdgeLengthM(max(cur.l, cur.w), min(cur.l, cur.w), sides),
							AreaM2:      round3(cur.l * cur.w / 1_000_000.0),
							Note:        cur.note,
						})
					}
				}
				cur = nil
			}
			if low == "блок" || low == "сборка" || low == "block" || low == "group" {
				curBlock = ""
			}
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			charBuf.Reset()
		}
	}

	if len(panels) == 0 {
		return errors.New("XML file does not contain Bazis-Mebelshchik or furniture panel specifications")
	}
	layoutFlatPanels(panels)
	return finalizeFurnitureSummary(s, "bazis-xml", projectName, 16, "", blockOrder, hardware, panels)
}

func inspectFurnitureCSV(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	rows, err := parseFurnitureCSVBytes(data)
	if err != nil {
		return err
	}
	var panels []FurniturePanelSummary
	var blocks []string
	seenBlocks := make(map[string]bool)
	defaultThick := 16.0
	for _, r := range rows {
		if defaultThick == 16.0 && r.ThicknessMm > 0 {
			defaultThick = r.ThicknessMm
		}
		mat := r.Decor
		if mat == "" {
			mat = fmt.Sprintf("ЛДСП %.0f мм", r.ThicknessMm)
		}
		if !seenBlocks[mat] {
			seenBlocks[mat] = true
			blocks = append(blocks, mat)
		}
		col, _ := guessDecorColor(mat)
		sides := inferEdgeSides(r.EdgeBanding)
		lenMm := max(r.DimA, r.DimB)
		widMm := min(r.DimA, r.DimB)
		if len(panels)+r.Qty > maxBazisPanels {
			return fmt.Errorf("cutlist CSV exceeds maximum expanded panel limit (%d)", maxBazisPanels)
		}
		for i := 0; i < r.Qty; i++ {
			id := fmt.Sprintf("panel-%d", len(panels)+1)
			panels = append(panels, FurniturePanelSummary{
				ID:          id,
				Name:        r.Name,
				Block:       mat,
				Orientation: "horizontal",
				LengthMm:    round2(lenMm),
				WidthMm:     round2(widMm),
				ThicknessMm: round2(r.ThicknessMm),
				Material:    mat,
				Color:       col,
				Grain:       inferGrain(mat),
				EdgeBanding: r.EdgeBanding,
				EdgeSides:   sides,
				EdgeLengthM: computeEdgeLengthM(lenMm, widMm, sides),
				AreaM2:      round3(lenMm * widMm / 1_000_000.0),
				Note:        r.Note,
			})
		}
	}
	layoutFlatPanels(panels)
	proj := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
	return finalizeFurnitureSummary(s, "cutlist-csv", proj, defaultThick, "", blocks, nil, panels)
}

func layoutFlatPanels(panels []FurniturePanelSummary) {
	const gap = 30.0
	const maxRowW = 2400.0
	curX, curY, rowDepth := 0.0, 0.0, 0.0
	lastMat := ""
	for i := range panels {
		p := &panels[i]
		if lastMat != "" && p.Material != lastMat {
			curX = 0
			curY += rowDepth + gap*2.5
			rowDepth = 0
		}
		if curX > 0 && curX+p.LengthMm > maxRowW {
			curX = 0
			curY += rowDepth + gap
			rowDepth = 0
		}
		p.MinMm = [3]float64{round2(curX), round2(curY), 0}
		p.MaxMm = [3]float64{round2(curX + p.LengthMm), round2(curY + p.WidthMm), round2(p.ThicknessMm)}
		curX += p.LengthMm + gap
		if p.WidthMm > rowDepth {
			rowDepth = p.WidthMm
		}
		lastMat = p.Material
	}
}

func finalizeFurnitureSummary(
	s *Summary,
	source, projectName string,
	defaultThick float64,
	companionCutlist string,
	blocks []string,
	hardware map[string]int,
	panels []FurniturePanelSummary,
) error {
	if len(projectName) > maxBazisFieldBytes {
		return fmt.Errorf("project name exceeds %d-byte limit", maxBazisFieldBytes)
	}
	if len(blocks) > maxBazisBlocks {
		return fmt.Errorf("furniture model exceeds maximum block count (%d)", maxBazisBlocks)
	}
	if len(hardware) > maxBazisHardware {
		return fmt.Errorf("furniture model exceeds maximum hardware entries (%d)", maxBazisHardware)
	}
	minB := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	maxB := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	totalAreaM2 := 0.0
	totalVolCm3 := 0.0
	totalSurfCm2 := 0.0
	totalEdgeM := 0.0
	expandedBytes := 0

	type matAgg struct {
		name     string
		color    string
		thick    float64
		count    int
		areaM2   float64
		textured bool
	}
	matMap := make(map[string]*matAgg)
	var matOrder []string
	edgeMap := make(map[string]*EdgeBandingSummary)
	var edgeOrder []string

	for _, p := range panels {
		if err := validateBazisPanelStrings(p.Name, p.Block, p.Material, p.EdgeBanding, p.Note); err != nil {
			return err
		}
		expandedBytes += len(p.ID) + len(p.Name) + len(p.Block) + len(p.Material) + len(p.EdgeBanding) + len(p.Note)
		if expandedBytes > maxBazisExpandedBytes {
			return fmt.Errorf("furniture model exceeds expanded metadata budget (%d KiB)", maxBazisExpandedBytes>>10)
		}
		for a := 0; a < 3; a++ {
			if p.MinMm[a] < minB[a] {
				minB[a] = p.MinMm[a]
			}
			if p.MaxMm[a] > maxB[a] {
				maxB[a] = p.MaxMm[a]
			}
		}
		dx := math.Abs(p.MaxMm[0] - p.MinMm[0])
		dy := math.Abs(p.MaxMm[1] - p.MinMm[1])
		dz := math.Abs(p.MaxMm[2] - p.MinMm[2])
		volCm3 := round2((dx * dy * dz) / 1000.0)
		totalVolCm3 += volCm3
		totalSurfCm2 += 2.0 * (dx*dy + dy*dz + dx*dz) / 100.0
		totalAreaM2 += p.AreaM2
		totalEdgeM += p.EdgeLengthM

		dims := [3]float64{round2(dx), round2(dy), round2(dz)}
		vCopy := volCm3
		s.Parts = append(s.Parts, PartSummary{
			ID:         p.ID,
			Name:       p.Name,
			Triangles:  12,
			Color:      p.Color,
			Dimensions: &dims,
			VolumeCm3:  &vCopy,
		})

		mKey := fmt.Sprintf("%s|%.1f", p.Material, p.ThicknessMm)
		ma, ok := matMap[mKey]
		if !ok {
			if len(matMap) >= maxBazisMaterials {
				return fmt.Errorf("furniture model exceeds maximum distinct material count (%d)", maxBazisMaterials)
			}
			col, wood := guessDecorColor(p.Material)
			ma = &matAgg{name: p.Material, color: col, thick: p.ThicknessMm, textured: wood}
			matMap[mKey] = ma
			matOrder = append(matOrder, mKey)
		}
		ma.count++
		ma.areaM2 += p.AreaM2

		if p.EdgeBanding != "" && p.EdgeLengthM > 0 {
			ea, ok := edgeMap[p.EdgeBanding]
			if !ok {
				if len(edgeMap) >= maxBazisEdgeBandings {
					return fmt.Errorf("furniture model exceeds maximum edge-banding variants (%d)", maxBazisEdgeBandings)
				}
				ea = &EdgeBandingSummary{Spec: p.EdgeBanding}
				edgeMap[p.EdgeBanding] = ea
				edgeOrder = append(edgeOrder, p.EdgeBanding)
			}
			ea.TotalMeters += p.EdgeLengthM
			ea.PanelCount++
		}
	}

	for _, k := range matOrder {
		ma := matMap[k]
		s.Materials = append(s.Materials, MaterialSummary{
			Name:        ma.name,
			Color:       ma.color,
			PartCount:   ma.count,
			AreaM2:      round3(ma.areaM2),
			ThicknessMm: round2(ma.thick),
			Textured:    ma.textured,
		})
	}
	var edgeList []EdgeBandingSummary
	for _, k := range edgeOrder {
		ea := edgeMap[k]
		ea.TotalMeters = round2(ea.TotalMeters)
		edgeList = append(edgeList, *ea)
	}
	var hwList []HardwareSummary
	if len(hardware) > 0 {
		names := make([]string, 0, len(hardware))
		for k := range hardware {
			names = append(names, k)
		}
		sort.Strings(names)
		for _, k := range names {
			hwList = append(hwList, HardwareSummary{Name: k, Count: hardware[k]})
		}
	}

	bbox := [6]float64{round3(minB[0]), round3(minB[1]), round3(minB[2]), round3(maxB[0]), round3(maxB[1]), round3(maxB[2])}
	dims := [3]float64{round2(maxB[0] - minB[0]), round2(maxB[1] - minB[1]), round2(maxB[2] - minB[2])}
	s.BBox = &bbox
	s.DimensionsMm = &dims
	s.Triangles = len(panels) * 12
	s.Vertices = len(panels) * 8
	vTotal := round2(totalVolCm3)
	aTotal := round2(totalSurfCm2)
	s.VolumeCm3 = &vTotal
	s.SurfaceAreaCm2 = &aTotal
	wt := true
	zero := 0
	inv := false
	s.Manifold = &ManifoldReport{
		Status:           "watertight",
		Checked:          true,
		Watertight:       &wt,
		OpenEdges:        &zero,
		NonManifoldEdges: &zero,
		InvertedWinding:  &inv,
	}
	s.EstimatedMassG = map[string]float64{
		"ЛДСП":   round2(totalVolCm3 * 0.68),
		"МДФ":    round2(totalVolCm3 * 0.76),
		"Фанера": round2(totalVolCm3 * 0.65),
	}
	estSheets := round2((totalAreaM2 * 1.15) / standardSheetAreaM2)
	s.Furniture = &FurnitureMetadata{
		Source:             source,
		ProjectName:        projectName,
		DefaultThicknessMm: round2(defaultThick),
		PanelCount:         len(panels),
		TotalAreaM2:        round3(totalAreaM2),
		EstimatedSheets:    estSheets,
		SheetFormatMm:      "2800×2070",
		TotalEdgeBandingM:  round2(totalEdgeM),
		CompanionCutlist:   companionCutlist,
		Blocks:             blocks,
		EdgeBandings:       edgeList,
		Hardware:           hwList,
		Panels:             panels,
	}
	return nil
}
