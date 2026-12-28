package formats

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

type MaterialSummary struct {
	Name        string  `json:"name"`
	Color       string  `json:"color,omitempty"`
	PartCount   int     `json:"partCount,omitempty"`
	AreaM2      float64 `json:"areaM2,omitempty"`
	ThicknessMm float64 `json:"thicknessMm,omitempty"`
	Textured    bool    `json:"textured,omitempty"`
}

func inspectDAE(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if !bytes.Contains(bytes.ToLower(data[:min(len(data), 4096)]), []byte("collada")) {
		return errors.New("invalid COLLADA (.dae) file header")
	}
	dec := xml.NewDecoder(bytes.NewReader(data))
	comp := newCompanionCollector(filepath.Dir(path))
	matSeen := make(map[string]bool)
	geomCount := 0
	inInitFrom := false
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		switch el := tok.(type) {
		case xml.StartElement:
			switch strings.ToLower(el.Name.Local) {
			case "geometry":
				geomCount++
			case "material":
				for _, a := range el.Attr {
					if a.Name.Local == "name" || a.Name.Local == "id" {
						name := strings.TrimSpace(a.Value)
						if name != "" && !matSeen[name] {
							matSeen[name] = true
							s.Materials = append(s.Materials, MaterialSummary{Name: name})
						}
						break
					}
				}
			case "init_from":
				inInitFrom = true
			}
		case xml.EndElement:
			if strings.ToLower(el.Name.Local) == "init_from" {
				inInitFrom = false
			}
		case xml.CharData:
			if inInitFrom {
				ref := strings.TrimSpace(string(el))
				if ref != "" && !strings.Contains(ref, "://") {
					_, _ = comp.add(filepath.Dir(path), ref)
				}
			}
		}
	}
	s.Companions = comp.list()
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "COLLADA", SolidCount: geomCount, Provisional: true}
	return nil
}

var wrlURLRe = regexp.MustCompile(`(?i)url\s*\[?\s*"([^"]+)"`)

func inspectWRL(path string, s *Summary) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	head := string(data[:min(len(data), 256)])
	if !strings.Contains(strings.ToUpper(head), "#VRML") {
		return errors.New("invalid VRML (.wrl) header: expected #VRML V2.0")
	}
	comp := newCompanionCollector(filepath.Dir(path))
	for _, m := range wrlURLRe.FindAllStringSubmatch(string(data[:min(len(data), 2<<20)]), 64) {
		ref := strings.TrimSpace(m[1])
		if ref != "" && !strings.Contains(ref, "://") {
			_, _ = comp.add(filepath.Dir(path), ref)
		}
	}
	s.Companions = comp.list()
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "VRML 2.0", Provisional: true}
	return nil
}

func inspectFBX(path string, s *Summary) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	head := make([]byte, 256)
	n, _ := io.ReadFull(f, head)
	slice := head[:n]
	isBinary := bytes.HasPrefix(slice, []byte("Kaydara FBX Binary  "))
	isASCII := bytes.Contains(slice, []byte("FBXHeaderExtension")) || bytes.HasPrefix(bytes.TrimSpace(slice), []byte("; FBX"))
	if !isBinary && !isASCII {
		return errors.New("invalid FBX header")
	}
	s.Provisional = true
	s.CAD = &CADMetadata{Schema: "FBX", Provisional: true}
	return nil
}

func inspectBazisBinary(path string, s *Summary) error {
	ext := strings.ToLower(filepath.Ext(path))
	return fmt.Errorf(
		"%s is a proprietary encrypted Bazis-Mebelshchik binary archive (Bazis-Soft does not publish an open specification). Export the project from Bazis-Mebelshchik as a Bazis Script (.js/.bscript), XML specification (.xml/.bxml), OBJ+MTL (.obj), COLLADA (.dae), VRML (.wrl), DXF (.dxf), or STEP (.step) to inspect geometry, materials, edge banding, and cutlists in Caliper",
		ext,
	)
}
