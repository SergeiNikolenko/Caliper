package formats

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/flate"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

const (
	maxAMFTriangles       = 2_000_000
	maxOFFTriangles       = 2_000_000
	maxPointCloudPoints   = 2_000_000
	maxBGCodeDecodedBytes = 64 << 20
)

func inspectGLBBytes(data []byte, s *Summary) error {
	if len(data) < 20 {
		return errors.New("GLB header truncated")
	}
	if binary.LittleEndian.Uint32(data[0:4]) != 0x46546C67 {
		return errors.New("invalid GLB magic header")
	}
	chunkLen := binary.LittleEndian.Uint32(data[12:16])
	chunkType := binary.LittleEndian.Uint32(data[16:20])
	if chunkType != 0x4E4F534A || chunkLen > 32<<20 || int64(20+chunkLen) > int64(len(data)) {
		return errors.New("invalid GLB JSON chunk")
	}
	return populateGLTFMetadata(data[20:20+chunkLen], "", s)
}

func inspectUSD(ctx context.Context, path string, s *Summary) error {
	ext := strings.ToLower(filepath.Ext(path))
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	head := make([]byte, 64)
	n, _ := io.ReadFull(f, head)
	slice := head[:n]

	needsCrateConvert := false
	switch ext {
	case ".usda":
		if !bytes.Contains(slice, []byte("#usda")) {
			return errors.New("invalid USDA file header")
		}
	case ".usdc":
		if !bytes.HasPrefix(slice, []byte("PXR-USDC")) {
			return errors.New("invalid USDC binary header")
		}
		needsCrateConvert = true
	case ".usd":
		if bytes.HasPrefix(slice, []byte("PXR-USDC")) {
			needsCrateConvert = true
		} else if !bytes.Contains(slice, []byte("#usda")) {
			return errors.New("invalid USD file header")
		}
	case ".usdz":
		zr, zerr := zip.NewReader(f, info.Size())
		if zerr != nil || len(zr.File) == 0 {
			return errors.New("invalid USDZ archive")
		}
		if len(zr.File) > max3MFEntries {
			return fmt.Errorf("USDZ archive exceeds maximum entry count (%d)", max3MFEntries)
		}
		var totalUncomp uint64
		foundUSD := false
		for _, zf := range zr.File {
			if strings.HasPrefix(zf.Name, "/") || strings.Contains(zf.Name, "..") {
				return errors.New("invalid USDZ archive")
			}
			if zf.UncompressedSize64 > maxSingle3MFEntryBytes || zf.CompressedSize64 > maxSingle3MFEntryBytes {
				return errors.New("USDZ archive exceeds decompressed size budget")
			}
			entryLimit := max(zf.UncompressedSize64, zf.CompressedSize64)
			totalUncomp += entryLimit
			if totalUncomp > maxDecompressed3MFBytes {
				return errors.New("USDZ archive exceeds decompressed size budget")
			}
			low := strings.ToLower(zf.Name)
			if strings.HasSuffix(low, ".usdc") {
				foundUSD = true
				needsCrateConvert = true
			} else if strings.HasSuffix(low, ".usda") {
				foundUSD = true
			} else if strings.HasSuffix(low, ".usd") {
				foundUSD = true
				rc, oerr := zf.Open()
				if oerr == nil {
					var mag [8]byte
					rn, _ := io.ReadFull(rc, mag[:])
					_ = rc.Close()
					if rn == 8 && bytes.Equal(mag[:], []byte("PXR-USDC")) {
						needsCrateConvert = true
					}
				}
			}
		}
		if !foundUSD {
			return errors.New("USDZ archive contains no USD scene")
		}
	}

	if needsCrateConvert {
		if findBlenderCLI() == "" {
			return errors.New("binary USD (.usdc/.usdz) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or ASCII .usda/.glb export")
		}
		glbBytes, ver, cerr := convertWithBlenderCLI(ctx, path, "usd")
		if cerr != nil {
			return cerr
		}
		if err := inspectGLBBytes(glbBytes, s); err != nil {
			return err
		}
		if len(s.Parts) == 0 && s.Triangles == 0 && s.Vertices == 0 {
			return errors.New("Blender conversion produced no geometry")
		}
		schema := "USD (Crate)"
		if ver != "" {
			schema = fmt.Sprintf("USD (Crate via Blender %s)", ver)
		}
		s.CAD = &CADMetadata{Schema: schema, SolidCount: len(s.Parts)}
		s.StreamFormat = "glb"
		s.StreamBytes = glbBytes
		return nil
	}

	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "USD (USDA)", Provisional: true}
	return nil
}

func inspectABC(ctx context.Context, path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	head := make([]byte, 16)
	n, _ := io.ReadFull(f, head)
	_ = f.Close()
	slice := head[:n]
	isOgawa := bytes.HasPrefix(slice, []byte("Ogawa"))
	isHDF5 := bytes.HasPrefix(slice, []byte{0x89, 'H', 'D', 'F', '\r', '\n', 0x1a, '\n'})
	if !isOgawa && !isHDF5 {
		return errors.New("invalid Alembic (.abc) header")
	}
	if findBlenderCLI() == "" {
		return errors.New("Alembic (.abc) requires CALIPER_ALLOW_BLENDER_CLI=1 with local Blender or .glb/.fbx export")
	}
	glbBytes, ver, cerr := convertWithBlenderCLI(ctx, path, "abc")
	if cerr != nil {
		return cerr
	}
	if err := inspectGLBBytes(glbBytes, s); err != nil {
		return err
	}
	if len(s.Parts) == 0 && s.Triangles == 0 && s.Vertices == 0 {
		return errors.New("Blender conversion produced no geometry")
	}
	schema := "Alembic"
	if ver != "" {
		schema = fmt.Sprintf("Alembic (via Blender %s)", ver)
	}
	s.CAD = &CADMetadata{Schema: schema, SolidCount: len(s.Parts)}
	s.StreamFormat = "glb"
	s.StreamBytes = glbBytes
	return nil
}

func inspectBREP(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	head := make([]byte, 512)
	n, _ := io.ReadFull(f, head)
	text := string(head[:n])
	if !strings.Contains(text, "DBRep_DrawableShape") && !strings.Contains(text, "CASCADE Topology") {
		return errors.New("invalid OpenCASCADE B-Rep (.brep) header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "OpenCASCADE B-Rep", Provisional: true}
	return nil
}

func inspect3DM(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	head := make([]byte, 40)
	n, _ := io.ReadFull(f, head)
	text := string(head[:n])
	if !strings.HasPrefix(text, "3D Geometry File Format") {
		return errors.New("invalid Rhino 3DM (.3dm) header")
	}
	ver := strings.TrimSpace(text[len("3D Geometry File Format"):])
	schema := "Rhino 3DM"
	if ver != "" {
		fields := strings.Fields(ver)
		if len(fields) > 0 {
			schema = "Rhino 3DM v" + fields[0]
		}
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: schema, Provisional: true}
	return nil
}

func readBoundedZipXML(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	var magic [4]byte
	n, _ := io.ReadFull(f, magic[:])
	_, _ = f.Seek(0, io.SeekStart)
	if n >= 2 && magic[0] == 'P' && magic[1] == 'K' {
		zr, err := zip.NewReader(f, info.Size())
		if err != nil || len(zr.File) == 0 {
			return nil, errors.New("invalid AMF archive")
		}
		if len(zr.File) > max3MFEntries {
			return nil, errors.New("AMF archive exceeds entry limit")
		}
		for _, zf := range zr.File {
			low := strings.ToLower(zf.Name)
			if strings.HasSuffix(low, ".amf") || strings.HasSuffix(low, ".xml") || len(zr.File) == 1 {
				rc, err := zf.Open()
				if err != nil {
					return nil, err
				}
				buf, rerr := io.ReadAll(io.LimitReader(rc, maxSingle3MFEntryBytes+1))
				_ = rc.Close()
				if rerr != nil {
					return nil, rerr
				}
				if int64(len(buf)) > maxSingle3MFEntryBytes {
					return nil, errors.New("AMF archive exceeds decompressed size budget")
				}
				return buf, nil
			}
		}
		return nil, errors.New("AMF archive contains no XML payload")
	}
	return io.ReadAll(io.LimitReader(f, maxInspectFileBytes))
}

func inspectAMF(path string, s *Summary) error {
	data, err := readBoundedZipXML(path)
	if err != nil {
		return err
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	acc := newMeshAccum(true)
	unitScale := 1.0
	foundAMF := false
	var curVerts []vec3
	var curCoord vec3
	var curTri [3]int
	var inVerts, inCoords, inTri, inVol bool
	var tagName string
	partIdx := 0
	volTris := 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("invalid AMF XML")
		}
		switch el := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(el.Name.Local)
			tagName = local
			switch local {
			case "amf":
				foundAMF = true
				for _, a := range el.Attr {
					if strings.EqualFold(a.Name.Local, "unit") {
						switch strings.ToLower(strings.TrimSpace(a.Value)) {
						case "meter", "metre":
							unitScale = 1000.0
						case "inch":
							unitScale = 25.4
						case "foot", "feet":
							unitScale = 304.8
						case "micron":
							unitScale = 0.001
						}
					}
				}
			case "mesh":
				curVerts = curVerts[:0]
			case "vertices":
				inVerts = true
			case "coordinates":
				if inVerts {
					inCoords = true
					curCoord = vec3{}
				}
			case "volume":
				inVol = true
				volTris = 0
			case "triangle":
				if inVol {
					inTri = true
					curTri = [3]int{-1, -1, -1}
				}
			}
		case xml.EndElement:
			local := strings.ToLower(el.Name.Local)
			switch local {
			case "vertices":
				inVerts = false
			case "coordinates":
				if inCoords {
					inCoords = false
					if !isFiniteVec3(curCoord) {
						return errors.New("model contains non-finite vertex coordinates")
					}
					if len(curVerts) >= maxBlendVertices {
						return errors.New("AMF geometry exceeds triangle budget")
					}
					curVerts = append(curVerts, vec3{curCoord[0] * unitScale, curCoord[1] * unitScale, curCoord[2] * unitScale})
				}
			case "triangle":
				if inTri {
					inTri = false
					if curTri[0] >= 0 && curTri[0] < len(curVerts) && curTri[1] >= 0 && curTri[1] < len(curVerts) && curTri[2] >= 0 && curTri[2] < len(curVerts) {
						if acc.triangles >= maxAMFTriangles {
							return errors.New("AMF geometry exceeds triangle budget")
						}
						if err := acc.addTri(curVerts[curTri[0]], curVerts[curTri[1]], curVerts[curTri[2]]); err != nil {
							return err
						}
						volTris++
					}
				}
			case "volume":
				if inVol {
					inVol = false
					if volTris > 0 {
						s.Parts = append(s.Parts, PartSummary{ID: fmt.Sprintf("amf-%d", partIdx), Name: fmt.Sprintf("Volume %d", partIdx+1), Triangles: volTris})
						partIdx++
					}
				}
			}
			tagName = ""
		case xml.CharData:
			txt := strings.TrimSpace(string(el))
			if txt == "" {
				continue
			}
			if inCoords {
				v, verr := strconv.ParseFloat(txt, 64)
				if verr != nil || !isFinite(v) {
					return errors.New("model contains non-finite vertex coordinates")
				}
				switch tagName {
				case "x":
					curCoord[0] = v
				case "y":
					curCoord[1] = v
				case "z":
					curCoord[2] = v
				}
			} else if inTri {
				v, verr := strconv.Atoi(txt)
				if verr == nil {
					switch tagName {
					case "v1":
						curTri[0] = v
					case "v2":
						curTri[1] = v
					case "v3":
						curTri[2] = v
					}
				}
			}
		}
	}
	if !foundAMF {
		return errors.New("invalid AMF header")
	}
	if acc.triangles == 0 {
		return errors.New("AMF file contains no triangles")
	}
	s.Vertices = acc.triangles * 3
	return acc.finalizeInto(s)
}

func decodeHeatshrink(src []byte, windowBits, lookaheadBits, maxOut int) ([]byte, error) {
	if windowBits < 4 || windowBits > 15 || lookaheadBits < 3 || lookaheadBits >= windowBits {
		return nil, errors.New("invalid heatshrink parameters")
	}
	out := make([]byte, 0, min(maxOut, len(src)*4))
	bitPos := 0
	totalBits := len(src) * 8
	readBits := func(n int) (int, bool) {
		if bitPos+n > totalBits {
			return 0, false
		}
		val := 0
		for i := 0; i < n; i++ {
			b := (src[bitPos>>3] >> uint(7-(bitPos&7))) & 1
			val = (val << 1) | int(b)
			bitPos++
		}
		return val, true
	}
	for len(out) < maxOut {
		tag, ok := readBits(1)
		if !ok {
			break
		}
		if tag == 1 {
			lit, ok := readBits(8)
			if !ok {
				break
			}
			out = append(out, byte(lit))
		} else {
			idx, ok1 := readBits(windowBits)
			cnt, ok2 := readBits(lookaheadBits)
			if !ok1 || !ok2 {
				break
			}
			dist := idx + 1
			length := cnt + 1
			if dist > len(out) {
				return nil, errors.New("corrupt heatshrink backreference")
			}
			if len(out)+length > maxOut {
				return nil, errors.New("bgcode block exceeds decompressed size budget")
			}
			for k := 0; k < length; k++ {
				out = append(out, out[len(out)-dist])
			}
		}
	}
	return out, nil
}

var meatpackStdTable = [15]byte{'0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', ' ', '\n', 'G', 'X'}
var meatpackNoSpaceTable = [15]byte{'0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.', 'E', '\n', 'G', 'X'}

func isGcodeParamLetter(b byte) bool {
	switch b {
	case 'X', 'Y', 'Z', 'E', 'F', 'I', 'J', 'K', 'P', 'R', 'S', 'T', 'A', 'B', 'C', 'U', 'V', 'W':
		return true
	default:
		return false
	}
}

func expandCompactedGcodeLine(line string) string {
	if len(line) < 3 {
		return line
	}
	first := line[0]
	if (first != 'G' && first != 'g' && first != 'M' && first != 'm' && first != 'T' && first != 't') || line[1] < '0' || line[1] > '9' {
		return line
	}
	codePart := line
	commentPart := ""
	if semi := strings.IndexByte(line, ';'); semi >= 0 {
		codePart = line[:semi]
		commentPart = line[semi:]
	}
	if strings.HasPrefix(strings.ToUpper(codePart), "M117") || strings.HasPrefix(strings.ToUpper(codePart), "M118") {
		return line
	}
	var b strings.Builder
	b.Grow(len(line) + 8)
	for i := 0; i < len(codePart); i++ {
		ch := codePart[i]
		if i > 1 && isGcodeParamLetter(ch) {
			prev := codePart[i-1]
			if (prev >= '0' && prev <= '9') || prev == '.' {
				b.WriteByte(' ')
			}
		}
		b.WriteByte(ch)
	}
	b.WriteString(commentPart)
	return b.String()
}

func restoreMeatpackSpaces(src []byte, maxOut int) ([]byte, error) {
	var out bytes.Buffer
	out.Grow(min(maxOut, len(src)+len(src)/8))
	sc := bufio.NewScanner(bytes.NewReader(src))
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		expanded := expandCompactedGcodeLine(sc.Text())
		if out.Len()+len(expanded)+1 > maxOut {
			return nil, errors.New("Binary G-code exceeds decoded size budget")
		}
		out.WriteString(expanded)
		out.WriteByte('\n')
	}
	if err := sc.Err(); err != nil {
		return nil, errors.New("corrupt Binary G-code payload")
	}
	return out.Bytes(), nil
}

func decodeMeatpack(src []byte, modified bool, maxOut int) ([]byte, error) {
	out := make([]byte, 0, min(maxOut, len(src)*2))
	packing := false
	noSpaces := false
	usedNoSpaces := modified
	fullCharCount := 0
	i := 0
	emit := func(b byte) error {
		if len(out) >= maxOut {
			return errors.New("bgcode exceeds decoded size budget")
		}
		out = append(out, b)
		return nil
	}
	for i < len(src) {
		if fullCharCount > 0 {
			if err := emit(src[i]); err != nil {
				return nil, err
			}
			fullCharCount--
			i++
			continue
		}
		if i+2 < len(src) && src[i] == 0xFF && src[i+1] == 0xFF {
			cmd := src[i+2]
			i += 3
			switch cmd {
			case 251:
				packing = true
			case 250:
				packing = false
			case 247:
				noSpaces = true
				usedNoSpaces = true
			case 246:
				noSpaces = false
			case 249:
				packing = false
				noSpaces = false
			}
			continue
		}
		b := src[i]
		i++
		if !packing {
			if err := emit(b); err != nil {
				return nil, err
			}
			continue
		}
		tbl := &meatpackStdTable
		if noSpaces {
			tbl = &meatpackNoSpaceTable
		}
		lo := b & 0x0F
		hi := (b >> 4) & 0x0F
		if lo == 0x0F && hi == 0x0F {
			fullCharCount = 2
			continue
		}
		if lo == 0x0F {
			if i >= len(src) {
				break
			}
			if err := emit(src[i]); err != nil {
				return nil, err
			}
			i++
			if err := emit(tbl[hi]); err != nil {
				return nil, err
			}
			continue
		}
		if hi == 0x0F {
			if err := emit(tbl[lo]); err != nil {
				return nil, err
			}
			if i < len(src) {
				if err := emit(src[i]); err != nil {
					return nil, err
				}
				i++
			}
			continue
		}
		if err := emit(tbl[lo]); err != nil {
			return nil, err
		}
		if modified && tbl[lo] == '\n' && tbl[hi] == '\n' {
			continue
		}
		if err := emit(tbl[hi]); err != nil {
			return nil, err
		}
	}
	if usedNoSpaces {
		return restoreMeatpackSpaces(out, maxOut)
	}
	return out, nil
}

func inspectBGCode(path string, s *Summary) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(raw) < 10 || string(raw[:4]) != "GCDE" {
		return errors.New("invalid Binary G-code (.bgcode) header")
	}
	ver := binary.LittleEndian.Uint32(raw[4:8])
	checksumType := binary.LittleEndian.Uint16(raw[8:10])
	if ver == 0 || ver > 2 {
		return errors.New("unsupported Binary G-code (.bgcode) version")
	}
	checksumSize := 0
	switch checksumType {
	case 0:
		checksumSize = 0
	case 1:
		checksumSize = 4
	default:
		return errors.New("unsupported Binary G-code checksum")
	}

	var decoded bytes.Buffer
	off := 10
	for off+8 <= len(raw) {
		blockStart := off
		bType := binary.LittleEndian.Uint16(raw[off : off+2])
		comp := binary.LittleEndian.Uint16(raw[off+2 : off+4])
		uncompU32 := binary.LittleEndian.Uint32(raw[off+4 : off+8])
		if uncompU32 > maxBGCodeDecodedBytes {
			return errors.New("Binary G-code exceeds decoded size budget")
		}
		uncompSize := int(uncompU32)
		off += 8
		dataSize := uncompSize
		if comp != 0 {
			if off+4 > len(raw) {
				return errors.New("truncated Binary G-code block")
			}
			dataU32 := binary.LittleEndian.Uint32(raw[off : off+4])
			if dataU32 > maxBGCodeDecodedBytes {
				return errors.New("Binary G-code exceeds decoded size budget")
			}
			dataSize = int(dataU32)
			off += 4
		}
		paramSize := 0
		var encoding uint16
		switch bType {
		case 0, 2, 3, 4, 1: // Metadata (0,2,3,4) & GCode (1) all have 2-byte encoding param
			paramSize = 2
		case 5: // Thumbnail: 6-byte params (format, width, height)
			paramSize = 6
		default:
			return errors.New("unknown Binary G-code block type")
		}
		if off+paramSize > len(raw) {
			return errors.New("truncated Binary G-code block parameters")
		}
		if paramSize >= 2 {
			encoding = binary.LittleEndian.Uint16(raw[off : off+2])
		}
		off += paramSize
		if dataSize < 0 || off+dataSize+checksumSize > len(raw) {
			return errors.New("truncated Binary G-code payload")
		}
		payload := raw[off : off+dataSize]
		if checksumType == 1 {
			wantCRC := binary.LittleEndian.Uint32(raw[off+dataSize : off+dataSize+4])
			gotCRC := crc32.ChecksumIEEE(raw[blockStart : off+dataSize])
			if gotCRC != wantCRC {
				return errors.New("corrupt Binary G-code CRC32 checksum")
			}
		}
		off += dataSize + checksumSize
		if bType == 5 {
			if comp != 0 {
				if uncompSize > 16<<20 {
					return errors.New("Binary G-code exceeds decoded size budget")
				}
				var thumbN int64
				switch comp {
				case 1:
					zr, zerr := zlib.NewReader(bytes.NewReader(payload))
					if zerr == nil {
						thumbN, err = io.Copy(io.Discard, io.LimitReader(zr, int64(uncompSize)+1))
						_ = zr.Close()
					} else {
						fr := flate.NewReader(bytes.NewReader(payload))
						thumbN, err = io.Copy(io.Discard, io.LimitReader(fr, int64(uncompSize)+1))
						_ = fr.Close()
					}
					if err != nil {
						return errors.New("corrupt compressed Binary G-code block")
					}
				case 2:
					tb, herr := decodeHeatshrink(payload, 11, 4, uncompSize+1)
					if herr != nil {
						return herr
					}
					thumbN = int64(len(tb))
				case 3:
					tb, herr := decodeHeatshrink(payload, 12, 4, uncompSize+1)
					if herr != nil {
						return herr
					}
					thumbN = int64(len(tb))
				default:
					return errors.New("unsupported Binary G-code compression")
				}
				if thumbN != int64(uncompSize) {
					return errors.New("corrupt Binary G-code block size")
				}
			}
			continue
		}
		if decoded.Len()+uncompSize > maxBGCodeDecodedBytes {
			return errors.New("Binary G-code exceeds decoded size budget")
		}
		var blockBytes []byte
		switch comp {
		case 0:
			blockBytes = payload
		case 1: // Deflate / zlib
			zr, zerr := zlib.NewReader(bytes.NewReader(payload))
			if zerr == nil {
				blockBytes, err = io.ReadAll(io.LimitReader(zr, int64(maxBGCodeDecodedBytes-decoded.Len()+1)))
				_ = zr.Close()
			} else {
				fr := flate.NewReader(bytes.NewReader(payload))
				blockBytes, err = io.ReadAll(io.LimitReader(fr, int64(maxBGCodeDecodedBytes-decoded.Len()+1)))
				_ = fr.Close()
			}
			if err != nil {
				return errors.New("corrupt compressed Binary G-code block")
			}
		case 2:
			blockBytes, err = decodeHeatshrink(payload, 11, 4, maxBGCodeDecodedBytes-decoded.Len())
			if err != nil {
				return err
			}
		case 3:
			blockBytes, err = decodeHeatshrink(payload, 12, 4, maxBGCodeDecodedBytes-decoded.Len())
			if err != nil {
				return err
			}
		default:
			return errors.New("unsupported Binary G-code compression")
		}
		if len(blockBytes) != uncompSize {
			return errors.New("corrupt Binary G-code block size")
		}
		if bType == 1 {
			switch encoding {
			case 0:
			case 1:
				blockBytes, err = decodeMeatpack(blockBytes, false, maxBGCodeDecodedBytes-decoded.Len())
				if err != nil {
					return err
				}
			case 2:
				blockBytes, err = decodeMeatpack(blockBytes, true, maxBGCodeDecodedBytes-decoded.Len())
				if err != nil {
					return err
				}
			default:
				return errors.New("unsupported Binary G-code encoding")
			}
			decoded.Write(blockBytes)
			if len(blockBytes) > 0 && blockBytes[len(blockBytes)-1] != '\n' {
				decoded.WriteByte('\n')
			}
		} else {
			// Metadata INI lines prefixed as G-code comments for unified inspection
			sc := bufio.NewScanner(bytes.NewReader(blockBytes))
			for sc.Scan() {
				line := strings.TrimSpace(sc.Text())
				if line != "" {
					decoded.WriteString("; ")
					decoded.WriteString(line)
					decoded.WriteByte('\n')
				}
			}
		}
		if decoded.Len() > maxBGCodeDecodedBytes {
			return errors.New("Binary G-code exceeds decoded size budget")
		}
	}
	decodedBytes := decoded.Bytes()
	if len(decodedBytes) == 0 {
		return errors.New("Binary G-code contains no printable extrusion moves")
	}
	if err := inspectGcodeReader(bytes.NewReader(decodedBytes), s); err != nil {
		return err
	}
	s.StreamFormat = "gcode"
	s.StreamBytes = decodedBytes
	return nil
}

func inspectOFF(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	nextLine := func() (string, bool) {
		for scanner.Scan() {
			line := scanner.Text()
			if hash := strings.IndexByte(line, '#'); hash >= 0 {
				line = line[:hash]
			}
			line = strings.TrimSpace(line)
			if line != "" {
				return line, true
			}
		}
		return "", false
	}
	first, ok := nextLine()
	if !ok {
		return errors.New("invalid OFF file header")
	}
	fields := strings.Fields(first)
	hdr := strings.ToUpper(fields[0])
	if !strings.HasSuffix(hdr, "OFF") {
		return errors.New("invalid OFF file header")
	}
	if strings.Contains(hdr, "C") {
		s.HasVertexColors = true
	}
	var counts []string
	if len(fields) >= 4 {
		counts = fields[1:4]
	} else {
		line, ok := nextLine()
		if !ok {
			return errors.New("OFF file missing vertex/face counts")
		}
		counts = strings.Fields(line)
	}
	if len(counts) < 2 {
		return errors.New("OFF file missing vertex/face counts")
	}
	nVerts, err1 := strconv.Atoi(counts[0])
	nFaces, err2 := strconv.Atoi(counts[1])
	if err1 != nil || err2 != nil || nVerts <= 0 || nVerts > maxPointCloudPoints || nFaces < 0 || nFaces > maxOFFTriangles {
		return errors.New("invalid OFF element counts")
	}
	verts := make([]vec3, 0, nVerts)
	for i := 0; i < nVerts; i++ {
		line, ok := nextLine()
		if !ok {
			return errors.New("truncated OFF vertex section")
		}
		fs := strings.Fields(line)
		if len(fs) < 3 {
			return errors.New("invalid OFF vertex line")
		}
		x, e1 := strconv.ParseFloat(fs[0], 64)
		y, e2 := strconv.ParseFloat(fs[1], 64)
		z, e3 := strconv.ParseFloat(fs[2], 64)
		if e1 != nil || e2 != nil || e3 != nil || !isFinite(x) || !isFinite(y) || !isFinite(z) {
			return errors.New("model contains non-finite vertex coordinates")
		}
		verts = append(verts, vec3{x, y, z})
	}
	acc := newMeshAccum(true)
	for i := 0; i < nFaces; i++ {
		line, ok := nextLine()
		if !ok {
			break
		}
		fs := strings.Fields(line)
		if len(fs) < 4 {
			continue
		}
		k, err := strconv.Atoi(fs[0])
		if err != nil || k < 3 || len(fs) < k+1 {
			continue
		}
		i0, e0 := strconv.Atoi(fs[1])
		if e0 != nil || i0 < 0 || i0 >= len(verts) {
			continue
		}
		for j := 2; j < k; j++ {
			ia, e1 := strconv.Atoi(fs[j])
			ib, e2 := strconv.Atoi(fs[j+1])
			if e1 == nil && e2 == nil && ia >= 0 && ia < len(verts) && ib >= 0 && ib < len(verts) {
				if acc.triangles >= maxOFFTriangles {
					return errors.New("OFF geometry exceeds triangle budget")
				}
				if err := acc.addTri(verts[i0], verts[ia], verts[ib]); err != nil {
					return err
				}
			}
		}
	}
	s.Vertices = len(verts)
	if acc.triangles == 0 {
		for _, v := range verts {
			_ = acc.expand(v)
		}
		s.PointCloud = true
		return acc.finalizeInto(s)
	}
	s.Parts = []PartSummary{{ID: "off-0", Name: s.FileName, Triangles: acc.triangles}}
	return acc.finalizeInto(s)
}

func inspect3DS(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var hdr [6]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return errors.New("invalid 3DS header")
	}
	chunkID := binary.LittleEndian.Uint16(hdr[0:2])
	if chunkID != 0x4D4D {
		return errors.New("invalid 3DS header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "3D Studio (.3ds)", Provisional: true}
	return nil
}

func inspectLWO(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var hdr [12]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return errors.New("invalid LightWave (.lwo) header")
	}
	form := string(hdr[0:4])
	sub := string(hdr[8:12])
	if form != "FORM" || (sub != "LWO2" && sub != "LWOB" && sub != "LWO3") {
		return errors.New("invalid LightWave (.lwo) header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "LightWave 3D (" + sub + ")", Provisional: true}
	return nil
}

func inspectKMZ(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	zr, err := zip.NewReader(f, info.Size())
	if err != nil || len(zr.File) == 0 {
		return errors.New("invalid KMZ archive")
	}
	if len(zr.File) > max3MFEntries {
		return fmt.Errorf("KMZ archive exceeds maximum entry count (%d)", max3MFEntries)
	}
	var totalUncomp uint64
	foundDAE := false
	for _, zf := range zr.File {
		if strings.HasPrefix(zf.Name, "/") || strings.Contains(zf.Name, "..") {
			return errors.New("invalid KMZ archive")
		}
		if zf.UncompressedSize64 > maxSingle3MFEntryBytes || zf.CompressedSize64 > maxSingle3MFEntryBytes {
			return errors.New("KMZ archive exceeds decompressed size budget")
		}
		totalUncomp += max(zf.UncompressedSize64, zf.CompressedSize64)
		if totalUncomp > maxDecompressed3MFBytes {
			return errors.New("KMZ archive exceeds decompressed size budget")
		}
		if strings.HasSuffix(strings.ToLower(zf.Name), ".dae") {
			rc, oerr := zf.Open()
			if oerr != nil {
				return errors.New("invalid KMZ archive")
			}
			nRead, rerr := io.Copy(io.Discard, io.LimitReader(rc, maxSingle3MFEntryBytes+1))
			_ = rc.Close()
			if rerr != nil {
				return errors.New("invalid KMZ archive")
			}
			if nRead > maxSingle3MFEntryBytes {
				return errors.New("KMZ archive exceeds decompressed size budget")
			}
			foundDAE = true
		}
	}
	if !foundDAE {
		return errors.New("KMZ archive contains no COLLADA model")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "KMZ (COLLADA)", Provisional: true}
	return nil
}

func inspectX3D(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	foundX3D := false
	shapes := 0
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errors.New("invalid X3D XML")
		}
		if el, ok := tok.(xml.StartElement); ok {
			switch strings.ToLower(el.Name.Local) {
			case "x3d":
				foundX3D = true
			case "shape":
				shapes++
			}
		}
	}
	if !foundX3D {
		return errors.New("invalid X3D header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "X3D", SolidCount: shapes, Provisional: true}
	return nil
}

func inspectVTK(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	head := make([]byte, 256)
	n, _ := io.ReadFull(f, head)
	if !strings.Contains(strings.ToLower(string(head[:n])), "# vtk datafile") {
		return errors.New("invalid VTK header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "VTK Legacy", Provisional: true}
	return nil
}

func inspectVOX(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	var hdr [8]byte
	if _, err := io.ReadFull(f, hdr[:]); err != nil {
		return errors.New("invalid MagicaVoxel (.vox) header")
	}
	if string(hdr[0:4]) != "VOX " {
		return errors.New("invalid MagicaVoxel (.vox) header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "MagicaVoxel", Provisional: true}
	return nil
}

func inspectPCD(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 16*1024), 1<<20)
	hasFields := false
	hasData := false
	points := 0
	for i := 0; i < 64 && scanner.Scan(); i++ {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		switch strings.ToUpper(fields[0]) {
		case "FIELDS":
			hasFields = true
			for _, fn := range fields[1:] {
				low := strings.ToLower(fn)
				if low == "rgb" || low == "rgba" {
					s.HasVertexColors = true
				}
			}
		case "POINTS":
			if v, err := strconv.Atoi(fields[1]); err == nil && v >= 0 {
				points = v
			}
		case "DATA":
			mode := strings.ToLower(fields[1])
			if mode == "ascii" || mode == "binary" || mode == "binary_compressed" {
				hasData = true
			}
		}
		if hasData {
			break
		}
	}
	if !hasFields || !hasData {
		return errors.New("invalid PCD header")
	}
	s.PointCloud = true
	s.Vertices = points
	s.Provisional = true
	s.Manifold = &ManifoldReport{Status: "inapplicable", Checked: false, Reason: "point_cloud"}
	return nil
}

func inspectPointCloudText(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 1<<20)
	acc := newMeshAccum(false)
	count := 0
	firstLine := true
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") {
			continue
		}
		fields := strings.Fields(strings.ReplaceAll(line, ",", " "))
		if firstLine && len(fields) == 1 {
			if _, err := strconv.Atoi(fields[0]); err == nil {
				firstLine = false
				continue
			}
		}
		firstLine = false
		if len(fields) < 3 {
			continue
		}
		x, e1 := strconv.ParseFloat(fields[0], 64)
		y, e2 := strconv.ParseFloat(fields[1], 64)
		z, e3 := strconv.ParseFloat(fields[2], 64)
		if e1 != nil || e2 != nil || e3 != nil {
			if count == 0 {
				continue
			}
			return errors.New("point cloud contains invalid coordinates")
		}
		if !isFinite(x) || !isFinite(y) || !isFinite(z) {
			return errors.New("model contains non-finite vertex coordinates")
		}
		count++
		if count > maxPointCloudPoints {
			return errors.New("point cloud exceeds vertex budget")
		}
		_ = acc.expand(vec3{x, y, z})
		if len(fields) >= 6 {
			s.HasVertexColors = true
		}
	}
	if count == 0 {
		return errors.New("point cloud contains no valid points")
	}
	s.PointCloud = true
	s.Vertices = count
	s.Parts = []PartSummary{{ID: "pts-0", Name: s.FileName, Triangles: 0}}
	return acc.finalizeInto(s)
}

func inspectBVH(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 16*1024), 1<<20)
	hasHierarchy := false
	hasMotion := false
	joints := 0
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		upper := strings.ToUpper(line)
		if upper == "HIERARCHY" {
			hasHierarchy = true
		} else if strings.HasPrefix(upper, "ROOT ") || strings.HasPrefix(upper, "JOINT ") {
			joints++
		} else if upper == "MOTION" {
			hasMotion = true
			break
		}
	}
	if !hasHierarchy || !hasMotion || joints == 0 {
		return errors.New("invalid BVH motion capture header")
	}
	s.Animations = 1
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "BVH Motion Capture", SolidCount: joints, Provisional: true}
	return nil
}
